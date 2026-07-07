/**
 * CORE MODULE - Bihar eProcurement Scraper
 * 
 * Unified configuration, selectors, parsers, validators, database, logging, utilities
 * Focus: Production-grade correctness, stale DOM detection, AngularJS modal handling
 * Database: Supabase (PostgreSQL)
 */

import { createClient } from '@supabase/supabase-js';
import winston from 'winston';
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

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
  SPINNER_HIDE_TIMEOUT: parseInt(process.env.SPINNER_HIDE_TIMEOUT || '15000'),
  DOM_STABLE_TIMEOUT: parseInt(process.env.DOM_STABLE_TIMEOUT || '5000'),
  IDENTITY_MATCH_TIMEOUT: parseInt(process.env.IDENTITY_MATCH_TIMEOUT || '5000'),
  DOM_MUTATION_QUIET_TIME: parseInt(process.env.DOM_MUTATION_QUIET_TIME || '1000'),
  
  // Supabase
  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_KEY: process.env.SUPABASE_KEY,
  SUPABASE_TABLE: process.env.SUPABASE_TABLE || 'tenders',
  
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
// SELECTORS - UPDATED FOR BIHAR EPROC
// ============================================================================

export const SELECTORS = {
  // Listing Page
  LISTING_TABLE: 'table[class*="table"]',
  LISTING_ROW: 'table tbody tr',
  TENDER_NUMBER_CELL: 'td:nth-child(1)',
  REFERENCE_NUMBER_CELL: 'td:nth-child(2)',
  NIT_NUMBER_CELL: 'td:nth-child(3)',
  DEPARTMENT_CELL: 'td:nth-child(4)',
  DESCRIPTION_CELL: 'td:nth-child(5)',
  VIEW_BUTTON: 'button[ng-click*="previewTender"], button[title*="View"], a[ng-click*="previewTender"]',
  
  // Modal - CORRECTED FOR myModalprev
  PREVIEW_MODAL: '#myModalprev, div[role="dialog"][class*="modal"], .modal.fade',
  MODAL_DIALOG: '.modal-dialog, .modal-content',
  LOADING_SPINNER: '.spinner, .loader, [class*="loading"], [ng-show*="loading"], .fa-spinner',
  MODAL_TITLE: '.modal-title, [class*="modal-title"], .modal-header h4',
  MODAL_BODY: '.modal-body',
  CLOSE_BUTTON: '.modal-header .close, [data-dismiss="modal"], [ng-click*="closeModal"], button[aria-label*="close"]',
  
  // Modal Backdrop (to dismiss)
  MODAL_BACKDROP: '.modal-backdrop.fade',
  
  // Tender Details Sections
  GENERAL_SECTION: '.modal-body > div:nth-child(1), [class*="general"]',
  FINANCIAL_SECTION: '[class*="financial"], [class*="amount"]',
  TECHNICAL_SECTION: '[class*="technical"]',
  DATES_SECTION: '[class*="date"], [class*="timeline"]',
  ELIGIBILITY_SECTION: '[class*="eligibility"]',
  PAYMENT_SECTION: '[class*="payment"]',
  ATTACHMENTS_SECTION: '[class*="attachment"], [class*="document"]',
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
// SUPABASE DATABASE
// ============================================================================

let supabase = null;

export async function initDatabase() {
  if (!CONFIG.SUPABASE_URL || !CONFIG.SUPABASE_KEY) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_KEY in environment variables');
  }
  
  try {
    supabase = createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_KEY);
    
    // Test connection by querying table count
    const { count, error } = await supabase
      .from(CONFIG.SUPABASE_TABLE)
      .select('*', { count: 'exact', head: true });
    
    if (error && error.code !== 'PGRST116') {
      // PGRST116 means table doesn't exist yet, which is fine
      throw error;
    }
    
    logger.info('Supabase connected', { 
      url: CONFIG.SUPABASE_URL,
      table: CONFIG.SUPABASE_TABLE,
    });
  } catch (error) {
    logger.error('Database connection failed', { error: error.message });
    throw error;
  }
}

export async function saveTender(tenderData) {
  try {
    const {
      tender_id, reference_number, nit_number, department, description,
      emd_amount, tender_fee, processing_fee, bid_value,
      submission_start, submission_end, opening_date,
      eligibility_text, payment_details, attachments, raw_data, fingerprint
    } = tenderData;
    
    const record = {
      tender_id,
      reference_number,
      nit_number,
      department,
      description,
      emd_amount,
      tender_fee,
      processing_fee,
      bid_value,
      submission_start,
      submission_end,
      opening_date,
      eligibility_text,
      payment_details,
      attachments_json: JSON.stringify(attachments || []),
      raw_data_json: JSON.stringify(raw_data || {}),
      fingerprint,
      status: 'valid',
      updated_at: new Date().toISOString(),
    };
    
    // Upsert: insert or update if tender_id already exists
    const { data, error } = await supabase
      .from(CONFIG.SUPABASE_TABLE)
      .upsert(record, { onConflict: 'tender_id' })
      .select();
    
    if (error) {
      logger.error('Save failed', { tender_id, error: error.message });
      throw error;
    }
    
    logger.info('Tender saved', { tender_id, fingerprint });
    return tender_id;
    
  } catch (error) {
    logger.error('Save failed', { error: error.message });
    throw error;
  }
}

export async function getTenderByFingerprint(fingerprint) {
  try {
    const { data, error } = await supabase
      .from(CONFIG.SUPABASE_TABLE)
      .select('*')
      .eq('fingerprint', fingerprint)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();
    
    if (error && error.code !== 'PGRST116') {
      // PGRST116 = no rows found, which is expected
      throw error;
    }
    
    return data || null;
    
  } catch (error) {
    logger.error('Fingerprint lookup failed', { fingerprint, error: error.message });
    throw error;
  }
}

export async function getTenderById(tenderId) {
  try {
    const { data, error } = await supabase
      .from(CONFIG.SUPABASE_TABLE)
      .select('*')
      .eq('tender_id', tenderId)
      .single();
    
    if (error && error.code !== 'PGRST116') {
      throw error;
    }
    
    return data || null;
    
  } catch (error) {
    logger.error('Tender lookup failed', { tender_id: tenderId, error: error.message });
    throw error;
  }
}

export async function closeDatabase() {
  // Supabase doesn't need explicit closing
  logger.info('Supabase connection closed');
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
  return crypto.createHash('md5').update(key).digest('hex');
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
    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
    logger.error('Failure screenshot captured', { path: screenshotPath });
    
    // HTML
    if (CONFIG.PRESERVE_HTML) {
      const htmlPath = path.join(CONFIG.SCREENSHOT_DIR, `${prefix}.html`);
      const html = await page.content().catch(() => '');
      await fs.writeFile(htmlPath, html);
      logger.error('Failure HTML captured', { path: htmlPath });
    }
    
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
      const tenderMatch = text.match(/Tender\s*(?:Number|ID)[:\s]*([^\n]+)/i);
      const refMatch = text.match(/Reference\s*(?:Number|ID)[:\s]*([^\n]+)/i);
      const nitMatch = text.match(/NIT\s*(?:Number|ID)[:\s]*([^\n]+)/i);
      const deptMatch = text.match(/Department[:\s]*([^\n]+)/i);
      const descMatch = text.match(/Description[:\s]*([^\n]+)/i);
      
      return {
        tender_id: tenderMatch ? tenderMatch[1].trim() : null,
        reference_number: refMatch ? refMatch[1].trim() : null,
        nit_number: nitMatch ? nitMatch[1].trim() : null,
        department: deptMatch ? deptMatch[1].trim() : null,
        description: descMatch ? descMatch[1].trim() : null,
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
      const emdMatch = text.match(/EMD[:\s]*[₹$]*\s*([\d,]+\.?\d*)/i);
      const feeMatch = text.match(/(?:Tender|Application)\s*Fee[:\s]*[₹$]*\s*([\d,]+\.?\d*)/i);
      const procMatch = text.match(/Processing\s*Fee[:\s]*[₹$]*\s*([\d,]+\.?\d*)/i);
      const bidMatch = text.match(/(?:Bid|Estimated)\s*Value[:\s]*[₹$]*\s*([\d,]+\.?\d*)/i);
      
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
      const subStartMatch = text.match(/Submission\s*Start[:\s]*([^\n]+)/i);
      const subEndMatch = text.match(/Submission\s*End[:\s]*([^\n]+)/i);
      const openMatch = text.match(/Opening\s*Date[:\s]*([^\n]+)/i);
      
      return {
        submission_start: subStartMatch ? subStartMatch[1].trim() : null,
        submission_end: subEndMatch ? subEndMatch[1].trim() : null,
        opening_date: openMatch ? openMatch[1].trim() : null,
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
      const attachmentLinks = document.querySelectorAll('a[href*="attachment"], a[href*="document"], a[href*="download"]');
      
      attachmentLinks.forEach(link => {
        rows.push({
          name: link.innerText.trim(),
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
  
  // Extract from modal (simplified)
  const modalData = await modalContent.evaluate(el => {
    return el.innerText;
  });
  
  const matchCount = Object.values(identity).filter(Boolean).length;
  const validMatch = matchCount >= 3;
  
  logger.info('Identity validation', { identity, matchCount, valid: validMatch });
  return { identity, valid: validMatch };
}
