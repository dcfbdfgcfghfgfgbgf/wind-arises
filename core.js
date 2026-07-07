/**
 * CORE MODULE - Bihar eProcurement Scraper
 * 
 * Unified configuration, selectors, parsers, validators, database, logging, utilities
 * Focus: Production-grade correctness, stale DOM detection, AngularJS modal handling
 */

import sqlite3 from 'sqlite3';
import winston from 'winston';
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ============================================================================
// CONFIGURATION
// ============================================================================

export const CONFIG = {
  PORTAL_URL: process.env.PORTAL_URL || 'https://eproc2.bihar.gov.in/EPSV2Web/openarea/tenderListingPage.action',
  HEADLESS: process.env.HEADLESS !== 'false',
  TIMEOUT: parseInt(process.env.TIMEOUT || '30000'),
  SLOW_MO: parseInt(process.env.SLOW_MO || '0'),
  
  // Waiting Strategy - Layered Readiness
  MODAL_VISIBLE_TIMEOUT: parseInt(process.env.MODAL_VISIBLE_TIMEOUT || '5000'),
  SPINNER_HIDE_TIMEOUT: parseInt(process.env.SPINNER_HIDE_TIMEOUT || '10000'),
  DOM_STABLE_TIMEOUT: parseInt(process.env.DOM_STABLE_TIMEOUT || '3000'),
  IDENTITY_MATCH_TIMEOUT: parseInt(process.env.IDENTITY_MATCH_TIMEOUT || '5000'),
  DOM_MUTATION_QUIET_TIME: parseInt(process.env.DOM_MUTATION_QUIET_TIME || '500'),
  
  // Database
  DB_PATH: process.env.DB_PATH || './tenders.db',
  
  // Logging
  LOG_LEVEL: process.env.LOG_LEVEL || 'info',
  LOG_FILE: process.env.LOG_FILE || './logs/scraper.log',
  
  // Retry Strategy
  MAX_CLICK_RETRIES: parseInt(process.env.MAX_CLICK_RETRIES || '3'),
  MAX_WAIT_RETRIES: parseInt(process.env.MAX_WAIT_RETRIES || '3'),
  MAX_PARSE_RETRIES: parseInt(process.env.MAX_PARSE_RETRIES || '2'),
  MAX_VALIDATION_RETRIES: parseInt(process.env.MAX_VALIDATION_RETRIES || '2'),
  
  // Failure Capture
  CAPTURE_FAILURES: process.env.CAPTURE_FAILURES !== 'false',
  SCREENSHOT_DIR: process.env.SCREENSHOT_DIR || './failures',
  PRESERVE_HTML: process.env.PRESERVE_HTML !== 'false',
};

// ============================================================================
// SELECTORS
// ============================================================================

export const SELECTORS = {
  // Listing Page
  LISTING_TABLE: 'table[role="grid"]',
  LISTING_ROW: 'tr[ng-repeat*="tender"]',
  TENDER_NUMBER_CELL: 'td:nth-child(1)',
  REFERENCE_NUMBER_CELL: 'td:nth-child(2)',
  NIT_NUMBER_CELL: 'td:nth-child(3)',
  DEPARTMENT_CELL: 'td:nth-child(4)',
  DESCRIPTION_CELL: 'td:nth-child(5)',
  VIEW_BUTTON: 'button[ng-click*="previewTender"], a[ng-click*="previewTender"]',
  
  // Modal
  PREVIEW_MODAL: '#previewTenderModal, .modal[ng-show*="preview"], [class*="preview"][class*="modal"]',
  MODAL_DIALOG: '.modal-dialog, .modal-content',
  LOADING_SPINNER: '.spinner, .loader, [class*="loading"], [ng-show*="loading"]',
  MODAL_TITLE: '.modal-title, [class*="modal-title"]',
  MODAL_BODY: '.modal-body',
  CLOSE_BUTTON: '[ng-click*="closeModal"], [data-dismiss="modal"], .close',
  
  // Tender Details Sections
  GENERAL_SECTION: '[ng-include*="tender"], [class*="general"], section:nth-of-type(1)',
  FINANCIAL_SECTION: '[class*="financial"], [class*="amount"], section:nth-of-type(2)',
  TECHNICAL_SECTION: '[class*="technical"], section:nth-of-type(3)',
  DATES_SECTION: '[class*="date"], [class*="timeline"], section:nth-of-type(4)',
  ELIGIBILITY_SECTION: '[class*="eligibility"], section:nth-of-type(5)',
  PAYMENT_SECTION: '[class*="payment"], section:nth-of-type(6)',
  ATTACHMENTS_SECTION: '[class*="attachment"], [class*="document"], section:nth-of-type(7)',
  
  // Field Selectors
  TENDER_ID: '[ng-bind*="tenderNumber"], [class*="tender-id"], td:has-text("Tender Number")',
  REFERENCE_ID: '[ng-bind*="referenceNumber"], [class*="reference-id"]',
  NIT_ID: '[ng-bind*="nitNumber"], [class*="nit-id"]',
  DEPARTMENT: '[ng-bind*="department"], [class*="department"]',
  DESCRIPTION: '[ng-bind*="description"], [class*="description"], p:first-child',
  
  // Financial Fields
  EMD_AMOUNT: '[ng-bind*="emd"], [class*="emd"], td:has-text("EMD")',
  TENDER_FEE: '[ng-bind*="fee"], [class*="tender-fee"], td:has-text("Fee")',
  PROCESSING_FEE: '[ng-bind*="processing"], [class*="processing-fee"]',
  BID_VALUE: '[ng-bind*="bidValue"], [class*="bid-value"]',
  
  // Attachments
  ATTACHMENT_TABLE: 'table[class*="attachment"], [class*="document-list"]',
  ATTACHMENT_ROW: 'tr[ng-repeat*="attachment"], [class*="attachment-item"]',
  ATTACHMENT_NAME: 'td:nth-child(1), [class*="attachment-name"]',
  ATTACHMENT_LINK: 'a[href*="attachment"], a[href*="document"]',
};

// ============================================================================
// LOGGER
// ============================================================================

const logDir = path.dirname(CONFIG.LOG_FILE);

export const logger = winston.createLogger({
  level: CONFIG.LOG_LEVEL,
  format: winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.errors({ stack: true }),
    winston.format.printf(({ timestamp, level, message, ...meta }) => {
      const metaStr = Object.keys(meta).length ? JSON.stringify(meta) : '';
      return `[${timestamp}] [${level.toUpperCase()}] ${message} ${metaStr}`;
    })
  ),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: CONFIG.LOG_FILE, maxsize: 5242880, maxFiles: 5 }),
  ],
});

// ============================================================================
// DATABASE
// ============================================================================

let db = null;

export async function initDatabase() {
  return new Promise((resolve, reject) => {
    db = new sqlite3.Database(CONFIG.DB_PATH, (err) => {
      if (err) {
        logger.error('Database connection failed', { error: err.message });
        reject(err);
      } else {
        logger.info('Database connected', { path: CONFIG.DB_PATH });
        
        db.run(`
          CREATE TABLE IF NOT EXISTS tenders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            tender_id TEXT UNIQUE NOT NULL,
            reference_number TEXT,
            nit_number TEXT,
            department TEXT,
            description TEXT,
            emd_amount REAL,
            tender_fee REAL,
            processing_fee REAL,
            bid_value REAL,
            submission_start TEXT,
            submission_end TEXT,
            opening_date TEXT,
            eligibility_text TEXT,
            payment_details TEXT,
            attachments_json TEXT,
            raw_data_json TEXT,
            fingerprint TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            status TEXT DEFAULT 'valid'
          )
        `, (err) => {
          if (err) {
            logger.error('Table creation failed', { error: err.message });
            reject(err);
          } else {
            logger.info('Database schema initialized');
            resolve();
          }
        });
      }
    });
  });
}

export async function saveTender(tenderData) {
  return new Promise((resolve, reject) => {
    const {
      tender_id, reference_number, nit_number, department, description,
      emd_amount, tender_fee, processing_fee, bid_value,
      submission_start, submission_end, opening_date,
      eligibility_text, payment_details, attachments, raw_data, fingerprint
    } = tenderData;
    
    const attachmentsJson = JSON.stringify(attachments || []);
    const rawDataJson = JSON.stringify(raw_data || {});
    
    db.run(
      `INSERT OR REPLACE INTO tenders (
        tender_id, reference_number, nit_number, department, description,
        emd_amount, tender_fee, processing_fee, bid_value,
        submission_start, submission_end, opening_date,
        eligibility_text, payment_details, attachments_json, raw_data_json, fingerprint
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tender_id, reference_number, nit_number, department, description,
        emd_amount, tender_fee, processing_fee, bid_value,
        submission_start, submission_end, opening_date,
        eligibility_text, payment_details, attachmentsJson, rawDataJson, fingerprint
      ],
      (err) => {
        if (err) {
          logger.error('Save failed', { tender_id, error: err.message });
          reject(err);
        } else {
          logger.info('Tender saved', { tender_id, fingerprint });
          resolve(tender_id);
        }
      }
    );
  });
}

export async function getTenderByFingerprint(fingerprint) {
  return new Promise((resolve, reject) => {
    db.get(
      'SELECT * FROM tenders WHERE fingerprint = ? ORDER BY created_at DESC LIMIT 1',
      [fingerprint],
      (err, row) => {
        if (err) reject(err);
        else resolve(row);
      }
    );
  });
}

export async function closeDatabase() {
  return new Promise((resolve, reject) => {
    if (db) {
      db.close((err) => {
        if (err) {
          logger.error('Database close failed', { error: err.message });
          reject(err);
        } else {
          logger.info('Database closed');
          resolve();
        }
      });
    } else {
      resolve();
    }
  });
}

// ============================================================================
// UTILITIES
// ============================================================================

export function sanitizeText(text) {
  if (!text) return '';
  return text.trim().replace(/\s+/g, ' ').replace(/[\n\r]/g, ' ');
}

export function extractNumber(text) {
  if (!text) return null;
  const match = text.match(/[\d,]+\.?\d*/);
  return match ? parseFloat(match[0].replace(/,/g, '')) : null;
}

export function normalizeAmount(amount) {
  if (amount === null || amount === undefined) return null;
  const num = typeof amount === 'number' ? amount : extractNumber(amount);
  return num !== null ? parseFloat(num.toFixed(2)) : null;
}

export function parseDate(dateStr) {
  if (!dateStr) return null;
  try {
    const date = new Date(dateStr);
    return date.toISOString().split('T')[0];
  } catch {
    return dateStr;
  }
}

export function createFingerprint(financial) {
  // Create unique fingerprint from financial data to detect stale DOM
  const key = `${financial.emd || ''}|${financial.tender_fee || ''}|${financial.processing_fee || ''}`;
  return require('crypto').createHash('md5').update(key).digest('hex');
}

export async function captureFailure(page, tenderIdentity, error) {
  if (!CONFIG.CAPTURE_FAILURES) return;
  
  try {
    await fs.mkdir(CONFIG.SCREENSHOT_DIR, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const tenderIdStr = tenderIdentity?.tender_id || 'unknown';
    const prefix = `${timestamp}_${tenderIdStr}`;
    
    // Screenshot
    const screenshotPath = path.join(CONFIG.SCREENSHOT_DIR, `${prefix}.png`);
    await page.screenshot({ path: screenshotPath, fullPage: true });
    logger.error('Failure screenshot captured', { path: screenshotPath });
    
    // HTML
    if (CONFIG.PRESERVE_HTML) {
      const htmlPath = path.join(CONFIG.SCREENSHOT_DIR, `${prefix}.html`);
      const html = await page.content();
      await fs.writeFile(htmlPath, html);
      logger.error('Failure HTML captured', { path: htmlPath });
    }
    
    // Console logs
    const logPath = path.join(CONFIG.SCREENSHOT_DIR, `${prefix}.log.json`);
    const logs = await page.evaluate(() => {
      return window.__consoleLogs || [];
    });
    await fs.writeFile(logPath, JSON.stringify({ error: error.message, logs }, null, 2));
    
  } catch (captureError) {
    logger.error('Failure capture failed', { error: captureError.message });
  }
}

export async function ensureLogsDir() {
  await fs.mkdir(logDir, { recursive: true });
}

// ============================================================================
// PARSERS
// ============================================================================

export async function parseGeneralSection(page) {
  try {
    const general = await page.evaluate(() => {
      const text = document.body.innerText;
      const tenderMatch = text.match(/Tender Number[:\s]*([A-Z0-9\-]+)/);
      const refMatch = text.match(/Reference Number[:\s]*([A-Z0-9\-]+)/);
      const nitMatch = text.match(/NIT Number[:\s]*([A-Z0-9\-]+)/);
      const deptMatch = text.match(/Department[:\s]*([^\n]+)/);
      const descMatch = text.match(/Description[:\s]*([^\n]+)/);
      
      return {
        tender_id: tenderMatch ? sanitizeText(tenderMatch[1]) : null,
        reference_number: refMatch ? sanitizeText(refMatch[1]) : null,
        nit_number: nitMatch ? sanitizeText(nitMatch[1]) : null,
        department: deptMatch ? sanitizeText(deptMatch[1]) : null,
        description: descMatch ? sanitizeText(descMatch[1]) : null,
      };
    });
    
    logger.info('General section parsed', general);
    return general;
  } catch (error) {
    logger.error('Parse general section failed', { error: error.message });
    throw error;
  }
}

export async function parseFinancialSection(page) {
  try {
    const financial = await page.evaluate(() => {
      const text = document.body.innerText;
      const emdMatch = text.match(/EMD[:\s]*[₹$]*\s*([\d,]+\.?\d*)/);
      const feeMatch = text.match(/Tender Fee[:\s]*[₹$]*\s*([\d,]+\.?\d*)/);
      const procMatch = text.match(/Processing Fee[:\s]*[₹$]*\s*([\d,]+\.?\d*)/);
      const bidMatch = text.match(/Bid Value[:\s]*[₹$]*\s*([\d,]+\.?\d*)/);
      
      return {
        emd: emdMatch ? emdMatch[1] : null,
        tender_fee: feeMatch ? feeMatch[1] : null,
        processing_fee: procMatch ? procMatch[1] : null,
        bid_value: bidMatch ? bidMatch[1] : null,
      };
    });
    
    // Normalize amounts
    const normalized = {
      emd: normalizeAmount(financial.emd),
      tender_fee: normalizeAmount(financial.tender_fee),
      processing_fee: normalizeAmount(financial.processing_fee),
      bid_value: normalizeAmount(financial.bid_value),
    };
    
    logger.info('Financial section parsed', normalized);
    return normalized;
  } catch (error) {
    logger.error('Parse financial section failed', { error: error.message });
    throw error;
  }
}

export async function parseDatesSection(page) {
  try {
    const dates = await page.evaluate(() => {
      const text = document.body.innerText;
      const subStartMatch = text.match(/Submission Start[:\s]*([^\n]+)/);
      const subEndMatch = text.match(/Submission End[:\s]*([^\n]+)/);
      const openMatch = text.match(/Opening Date[:\s]*([^\n]+)/);
      
      return {
        submission_start: subStartMatch ? parseDate(subStartMatch[1]) : null,
        submission_end: subEndMatch ? parseDate(subEndMatch[1]) : null,
        opening_date: openMatch ? parseDate(openMatch[1]) : null,
      };
    });
    
    logger.info('Dates section parsed', dates);
    return dates;
  } catch (error) {
    logger.error('Parse dates section failed', { error: error.message });
    throw error;
  }
}

export async function parseAttachmentsSection(page) {
  try {
    const attachments = await page.evaluate(() => {
      const rows = [];
      const attachmentLinks = document.querySelectorAll('a[href*="attachment"], a[href*="document"]');
      
      attachmentLinks.forEach(link => {
        rows.push({
          name: sanitizeText(link.innerText),
          url: link.href,
          type: link.href.split('.').pop() || 'unknown',
        });
      });
      
      return rows;
    });
    
    logger.info('Attachments parsed', { count: attachments.length });
    return attachments;
  } catch (error) {
    logger.error('Parse attachments failed', { error: error.message });
    throw error;
  }
}

// ============================================================================
// VALIDATION
// ============================================================================

export async function validateTenderData(tenderData) {
  const errors = [];
  
  // Required fields
  if (!tenderData.tender_id) errors.push('Missing tender_id');
  if (!tenderData.department) errors.push('Missing department');
  if (!tenderData.description) errors.push('Missing description');
  
  // Identity validation
  if (!tenderData.reference_number && !tenderData.nit_number) {
    errors.push('Missing both reference_number and nit_number');
  }
  
  // Financial validation (at least one should exist)
  if (!tenderData.emd_amount && !tenderData.tender_fee && !tenderData.bid_value) {
    errors.push('No financial data found');
  }
  
  // Fingerprint validation
  if (!tenderData.fingerprint) {
    errors.push('Missing fingerprint');
  }
  
  if (errors.length > 0) {
    logger.warn('Validation failed', { tender_id: tenderData.tender_id, errors });
    return { valid: false, errors };
  }
  
  logger.info('Validation passed', { tender_id: tenderData.tender_id });
  return { valid: true, errors: [] };
}

// ============================================================================
// IDENTITY MATCHER
// ============================================================================

export function fuzzyMatch(listingText, modalText) {
  if (!listingText || !modalText) return false;
  const listing = listingText.toLowerCase().trim();
  const modal = modalText.toLowerCase().trim();
  
  // Check if modal contains most of listing text (accounts for truncation)
  if (modal.includes(listing)) return true;
  
  // Check if they share significant words
  const listingWords = listing.split(/\s+/).filter(w => w.length > 3);
  const matchedWords = listingWords.filter(w => modal.includes(w));
  
  return matchedWords.length >= Math.ceil(listingWords.length * 0.7);
}

export async function validateIdentity(clickedRow, modalContent) {
  const identity = {
    tender_id_match: false,
    reference_match: false,
    nit_match: false,
    department_match: false,
    description_match: false,
  };
  
  // Extract from clicked row
  const rowData = await clickedRow.evaluate(el => {
    const cells = el.querySelectorAll('td');
    return {
      tender_id: cells[0]?.innerText || '',
      reference: cells[1]?.innerText || '',
      nit: cells[2]?.innerText || '',
      department: cells[3]?.innerText || '',
      description: cells[4]?.innerText || '',
    };
  });
  
  // Extract from modal
  const modalData = await modalContent.evaluate(el => {
    const text = el.innerText;
    return text;
  });
  
  // Compare (fuzzy for description due to truncation)
  if (rowData.tender_id && modalData.includes(rowData.tender_id)) {
    identity.tender_id_match = true;
  }
  if (rowData.reference && modalData.includes(rowData.reference)) {
    identity.reference_match = true;
  }
  if (rowData.nit && modalData.includes(rowData.nit)) {
    identity.nit_match = true;
  }
  if (rowData.department && modalData.includes(rowData.department)) {
    identity.department_match = true;
  }
  if (rowData.description && fuzzyMatch(rowData.description, modalData)) {
    identity.description_match = true;
  }
  
  const matchCount = Object.values(identity).filter(Boolean).length;
  const validMatch = matchCount >= 3; // At least 3 fields must match
  
  logger.info('Identity validation', { identity, matchCount, valid: validMatch });
  return { identity, valid: validMatch };
}
