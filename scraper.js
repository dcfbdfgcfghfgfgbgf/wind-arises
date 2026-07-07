#!/usr/bin/env node

/**
 * BIHAR EPROC SCRAPER - Main Orchestrator
 * 
 * Production-grade scraper for Bihar eProcurement Portal
 * Handles AngularJS modal rendering, stale DOM detection, retry strategies
 */

import 'dotenv/config';
import { chromium } from 'playwright';
import {
  CONFIG, SELECTORS, logger, initDatabase, closeDatabase, saveTender,
  getTenderByFingerprint, parseGeneralSection, parseFinancialSection,
  parseDatesSection, parseAttachmentsSection, validateTenderData,
  fuzzyMatch, sanitizeText, normalizeAmount, createFingerprint,
  captureFailure, ensureLogsDir,
} from './core.js';

// ============================================================================
// MAIN SCRAPER CLASS
// ============================================================================

class BihareProcScraper {
  constructor() {
    this.browser = null;
    this.page = null;
    this.tenderQueue = [];
    this.processedCount = 0;
    this.failedCount = 0;
  }

  async init() {
    logger.info('Initializing scraper', { portal: CONFIG.PORTAL_URL });
    await ensureLogsDir();
    await initDatabase();
    
    this.browser = await chromium.launch({
      headless: CONFIG.HEADLESS,
      slowMo: CONFIG.SLOW_MO,
    });
    
    this.page = await this.browser.newPage();
    this.page.setDefaultTimeout(CONFIG.TIMEOUT);
    
    // Capture console logs for debugging
    this.page.on('console', msg => {
      logger.debug('Browser console', { type: msg.type(), text: msg.text() });
    });
    
    logger.info('Scraper initialized');
  }

  async shutdown() {
    logger.info('Shutting down scraper');
    if (this.page) await this.page.close();
    if (this.browser) await this.browser.close();
    await closeDatabase();
    logger.info('Scraper shutdown complete', { processed: this.processedCount, failed: this.failedCount });
  }

  // ========================================================================
  // LISTING STRATEGY: Build Work Queue
  // ========================================================================

  async extractListing() {
    logger.info('Extracting listing page');
    await this.page.goto(CONFIG.PORTAL_URL, { waitUntil: 'networkidle' });
    
    // Just wait for rows to exist in DOM (don't check visibility)
    await this.page.locator(SELECTORS.LISTING_ROW).first().waitFor({ timeout: CONFIG.TIMEOUT });
    logger.debug('Listing rows found');
    
    // Give Angular time to render completely
    await this.page.waitForTimeout(2000);
    
    const tenders = await this.page.evaluate((selector) => {
      const rows = document.querySelectorAll(selector);
      const results = [];
      
      rows.forEach(row => {
        const cells = row.querySelectorAll('td');
        if (cells.length >= 5) {
          results.push({
            tender_id: cells[0]?.innerText.trim() || null,
            reference_number: cells[1]?.innerText.trim() || null,
            nit_number: cells[2]?.innerText.trim() || null,
            department: cells[3]?.innerText.trim() || null,
            description: cells[4]?.innerText.trim() || null,
            selector_index: results.length,
          });
        }
      });
      
      return results;
    }, SELECTORS.LISTING_ROW);
    
    this.tenderQueue = tenders;
    logger.info('Listing extracted', { count: tenders.length });
    return tenders;
  }

  // ========================================================================
  // WAITING STRATEGY: Layered Readiness Detection
  // ========================================================================

  async waitForModalReady(tenderIdentity, previousFingerprint = null) {
    logger.info('Waiting for modal readiness', { tender_id: tenderIdentity.tender_id });
    
    // 1. Wait for modal visible
    try {
      await this.page.locator(SELECTORS.PREVIEW_MODAL).first().waitFor({ 
        timeout: CONFIG.MODAL_VISIBLE_TIMEOUT,
        state: 'visible'
      });
      logger.debug('Modal visible');
    } catch {
      throw new Error('Modal did not appear');
    }
    
    // 2. Wait for loading spinner to hide
    try {
      const spinner = this.page.locator(SELECTORS.LOADING_SPINNER).first();
      const spinnerExists = await spinner.count() > 0;
      
      if (spinnerExists) {
        await spinner.waitFor({
          timeout: CONFIG.SPINNER_HIDE_TIMEOUT,
          state: 'hidden'
        });
      }
      logger.debug('Loading spinner hidden');
    } catch {
      logger.warn('Spinner timeout (may be already hidden)');
    }
    
    // 3. Wait for DOM mutations to settle
    await this.waitForDOMStable();
    
    logger.info('Modal ready', { tender_id: tenderIdentity.tender_id });
  }

  async waitForDOMStable() {
    logger.debug('Waiting for DOM to stabilize');
    
    await this.page.evaluate(({ quietTime }) => {
      return new Promise((resolve) => {
        let lastMutationTime = Date.now();
        
        const observer = new MutationObserver(() => {
          lastMutationTime = Date.now();
        });
        
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
        
        // Check every 100ms if DOM is stable
        const checker = setInterval(() => {
          if (Date.now() - lastMutationTime > quietTime) {
            clearInterval(checker);
            observer.disconnect();
            resolve();
          }
        }, 100);
      });
    }, { quietTime: CONFIG.DOM_MUTATION_QUIET_TIME });
  }

  // ========================================================================
  // CLICK & OPEN STRATEGY
  // ========================================================================

  async openTenderModal(tenderIdentity, retryCount = 0) {
    try {
      logger.info('Opening tender modal', { tender_id: tenderIdentity.tender_id, attempt: retryCount + 1 });
      
      // Re-locate row before every click (rows may shift)
      const row = await this.locateRow(tenderIdentity);
      if (!row) {
        throw new Error('Could not locate row in listing');
      }
      
      // Scroll into view before clicking
      await row.scrollIntoViewIfNeeded();
      await this.page.waitForTimeout(300);
      
      // Click View button with force to bypass any overlays
      const viewButton = await row.locator(SELECTORS.VIEW_BUTTON).first();
      await viewButton.click({ force: true });
      
      // Wait for modal to be ready
      await this.waitForModalReady(tenderIdentity);
      
      logger.info('Tender modal opened successfully', { tender_id: tenderIdentity.tender_id });
      
    } catch (error) {
      if (retryCount < CONFIG.MAX_CLICK_RETRIES) {
        logger.warn('Click failed, retrying', { tender_id: tenderIdentity.tender_id, error: error.message });
        await this.page.waitForTimeout(1000);
        return this.openTenderModal(tenderIdentity, retryCount + 1);
      }
      throw error;
    }
  }

  async locateRow(tenderIdentity) {
    logger.debug('Locating row in listing', { tender_id: tenderIdentity.tender_id });
    
    const rows = await this.page.locator(SELECTORS.LISTING_ROW).all();
    logger.debug('Total rows available', { count: rows.length });
    
    for (const row of rows) {
      const text = await row.innerText();
      
      // Match on tender_id (required)
      if (tenderIdentity.tender_id && !text.includes(tenderIdentity.tender_id)) {
        continue;
      }
      
      // Match on department
      if (tenderIdentity.department && !text.includes(tenderIdentity.department)) {
        continue;
      }
      
      // Fuzzy match description
      if (tenderIdentity.description) {
        if (!fuzzyMatch(tenderIdentity.description, text)) {
          continue;
        }
      }
      
      logger.debug('Row located', { tender_id: tenderIdentity.tender_id });
      return row;
    }
    
    return null;
  }

  // ========================================================================
  // PARSING STRATEGY
  // ========================================================================

  async parseTender(retryCount = 0) {
    try {
      logger.info('Parsing tender', { attempt: retryCount + 1 });
      
      const general = await parseGeneralSection(this.page);
      const financial = await parseFinancialSection(this.page);
      const dates = await parseDatesSection(this.page);
      const attachments = await parseAttachmentsSection(this.page);
      
      const fingerprint = createFingerprint(financial);
      
      const tenderData = {
        tender_id: general.tender_id,
        reference_number: general.reference_number,
        nit_number: general.nit_number,
        department: general.department,
        description: general.description,
        emd_amount: financial.emd,
        tender_fee: financial.tender_fee,
        processing_fee: financial.processing_fee,
        bid_value: financial.bid_value,
        submission_start: dates.submission_start,
        submission_end: dates.submission_end,
        opening_date: dates.opening_date,
        eligibility_text: null,
        payment_details: null,
        attachments,
        raw_data: { general, financial, dates },
        fingerprint,
      };
      
      logger.info('Tender parsed', { tender_id: tenderData.tender_id });
      return tenderData;
      
    } catch (error) {
      if (retryCount < CONFIG.MAX_PARSE_RETRIES) {
        logger.warn('Parse failed, retrying', { error: error.message });
        await this.page.waitForTimeout(500);
        return this.parseTender(retryCount + 1);
      }
      throw error;
    }
  }

  // ========================================================================
  // VALIDATION & PERSISTENCE
  // ========================================================================

  async validateAndSave(tenderData, retryCount = 0) {
    try {
      logger.info('Validating tender', { tender_id: tenderData.tender_id });
      
      const validation = await validateTenderData(tenderData);
      if (!validation.valid) {
        throw new Error(`Validation failed: ${validation.errors.join(', ')}`);
      }
      
      // Check for duplicates using fingerprint
      const existing = await getTenderByFingerprint(tenderData.fingerprint);
      if (existing) {
        logger.warn('Duplicate tender detected', { tender_id: tenderData.tender_id });
        return;
      }
      
      // Save to database
      await saveTender(tenderData);
      this.processedCount++;
      logger.info('Tender persisted', { tender_id: tenderData.tender_id });
      
    } catch (error) {
      if (retryCount < CONFIG.MAX_VALIDATION_RETRIES) {
        logger.warn('Validation failed, retrying', { tender_id: tenderData.tender_id, error: error.message });
        await this.page.waitForTimeout(500);
        return this.validateAndSave(tenderData, retryCount + 1);
      }
      this.failedCount++;
      throw error;
    }
  }

  // ========================================================================
  // MODAL CLOSE & RECOVERY
  // ========================================================================

  async closeModal() {
    logger.debug('Closing modal');
    try {
      const closeBtn = this.page.locator(SELECTORS.CLOSE_BUTTON).first();
      const btnExists = await closeBtn.count() > 0;
      if (btnExists) {
        await closeBtn.click().catch(() => {});
      }
    } catch {
      // Try Escape key
      await this.page.keyboard.press('Escape').catch(() => {});
      await this.page.waitForTimeout(500);
    }
  }

  async recover() {
    logger.warn('Attempting recovery');
    try {
      await this.closeModal();
      await this.page.keyboard.press('Escape').catch(() => {});
      await this.page.waitForTimeout(1000);
      
      // Reload page if still stuck
      await this.page.reload({ waitUntil: 'networkidle' });
      logger.info('Recovery successful');
      return true;
    } catch {
      logger.error('Recovery failed, restart required');
      return false;
    }
  }

  // ========================================================================
  // MAIN PROCESSING LOOP
  // ========================================================================

  async processTender(tenderIdentity) {
    try {
      // 1. Open modal
      await this.openTenderModal(tenderIdentity);
      
      // 2. Parse tender
      const tenderData = await this.parseTender();
      
      // 3. Validate and save
      await this.validateAndSave(tenderData);
      
    } catch (error) {
      logger.error('Tender processing failed', {
        tender_id: tenderIdentity.tender_id,
        error: error.message,
      });
      
      this.failedCount++;
      
      // Capture failure artifacts
      await captureFailure(this.page, tenderIdentity, error);
      
      // Attempt recovery
      const recovered = await this.recover();
      if (!recovered) {
        logger.warn('Skipping tender due to unrecoverable error', { tender_id: tenderIdentity.tender_id });
        // Don't throw - continue with next tender
      }
      
    } finally {
      // Always try to close modal
      try {
        await this.closeModal();
      } catch {
        logger.debug('Modal close attempt failed');
      }
    }
  }

  async run() {
    try {
      await this.init();
      
      // Extract listing
      await this.extractListing();
      
      if (this.tenderQueue.length === 0) {
        logger.info('No tenders found in listing');
        return;
      }
      
      logger.info('Starting processing', { count: this.tenderQueue.length });
      
      // Process each tender (limit to first 5 for testing)
      const tenderToProcess = this.tenderQueue.slice(0, 5);
      for (const tender of tenderToProcess) {
        await this.processTender(tender);
        
        // Small delay between tenders to avoid overwhelming server
        await this.page.waitForTimeout(1000);
      }
      
      logger.info('Scraping completed', {
        total: this.tenderQueue.length,
        processed: this.processedCount,
        failed: this.failedCount,
      });
      
    } catch (error) {
      logger.error('Fatal scraper error', { error: error.message, stack: error.stack });
      process.exit(1);
      
    } finally {
      await this.shutdown();
    }
  }
}

// ============================================================================
// ENTRY POINT
// ============================================================================

const scraper = new BihareProcScraper();
scraper.run().catch(error => {
  logger.error('Unhandled error', { error: error.message });
  process.exit(1);
});
