# Bihar eProcurement Scraper

Production-grade Playwright scraper for the Bihar eProcurement Portal with advanced AngularJS modal handling, stale DOM detection, and robust error recovery. **Data persisted to Supabase PostgreSQL.**

## Architecture

**Only 2 source files:**

1. **core.js** - Unified module with:
   - Configuration management
   - CSS selectors
   - Winston logger
   - Supabase client (PostgreSQL)
   - Data parsers (general, financial, dates, attachments)
   - Validators (tender data, identity matching)
   - Utility functions (sanitization, normalization, fingerprinting)

2. **scraper.js** - Main orchestrator with:
   - Listing extraction and work queue
   - Layered readiness detection
   - Click & locate strategy
   - Parsing with retries
   - Validation & persistence
   - Modal recovery

## Key Features

### Stale DOM Detection
- **Financial fingerprinting** - Detects when modal content hasn't changed
- **Identity validation** - Verifies clicked row matches modal content
- **DOM mutation monitoring** - Waits for DOM to stabilize before parsing

### Layered Waiting Strategy
```
Modal visible → Spinner hidden → DOM stable → Identity verified → Fingerprint validated → Ready to parse
```

### Robust Retry Logic
- **Click retries** - Relocates row and retries if click fails
- **Wait retries** - Waits for modal readiness with exponential backoff
- **Parse retries** - Retries parsing if extraction fails
- **Validation retries** - Validates data before persistence

### Failure Recovery
- Modal close → Escape key → Reload page → (Optional) Browser restart
- Automatic artifact capture (screenshots, HTML, console logs)

## Setup

### 1. Install Dependencies

```bash
npm install
```

### 2. Create Supabase Table

Create a new table in your Supabase database:

```sql
CREATE TABLE tenders (
  id BIGSERIAL PRIMARY KEY,
  tender_id TEXT UNIQUE NOT NULL,
  reference_number TEXT,
  nit_number TEXT,
  department TEXT,
  description TEXT,
  emd_amount DECIMAL(15,2),
  tender_fee DECIMAL(15,2),
  processing_fee DECIMAL(15,2),
  bid_value DECIMAL(15,2),
  submission_start DATE,
  submission_end DATE,
  opening_date DATE,
  eligibility_text TEXT,
  payment_details TEXT,
  attachments_json JSONB,
  raw_data_json JSONB,
  fingerprint TEXT,
  status TEXT DEFAULT 'valid',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_tenders_fingerprint ON tenders(fingerprint);
CREATE INDEX idx_tenders_department ON tenders(department);
```

### 3. Configure Environment

```bash
cp .env.example .env
```

Edit `.env` with your Supabase credentials:

```env
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_KEY=your-anon-key-from-supabase
SUPABASE_TABLE=tenders
```

Find these in Supabase dashboard:
- **Project URL**: Settings → API → Project URL
- **API Keys**: Settings → API → Project API keys (use anon key)

## Usage

```bash
npm start
```

The scraper will:
1. Extract tender listing from Bihar eProcurement portal
2. Build work queue with tender identities
3. Open each tender's preview modal
4. Validate that correct tender loaded (identity matching)
5. Parse all sections (general, financial, dates, attachments)
6. Validate data completeness
7. Save to Supabase PostgreSQL database
8. Close modal and move to next tender

## Database

Supabase PostgreSQL schema with columns:
- `tender_id` (unique, primary identifier)
- `reference_number`, `nit_number`, `department`
- Financial data: `emd_amount`, `tender_fee`, `processing_fee`, `bid_value`
- Dates: `submission_start`, `submission_end`, `opening_date`
- `eligibility_text`, `payment_details`
- `attachments_json` (JSONB array of attachment objects)
- `raw_data_json` (full parsed data for debugging)
- `fingerprint` (MD5 hash for duplicate detection)
- `status`, `created_at`, `updated_at`

### Query Data

View data in Supabase:
1. Go to [Supabase Dashboard](https://supabase.com/dashboard)
2. Select your project
3. Navigate to **SQL Editor**
4. Run queries:

```sql
-- Count tenders
SELECT COUNT(*) FROM tenders;

-- View recent tenders
SELECT tender_id, department, created_at FROM tenders 
ORDER BY created_at DESC LIMIT 20;

-- Find by department
SELECT tender_id, description FROM tenders 
WHERE department ILIKE '%water%' LIMIT 10;
```

Or use REST API:
```bash
curl https://your-project.supabase.co/rest/v1/tenders \
  -H "Authorization: Bearer your-anon-key" \
  -H "Accept: application/json"
```

## Logging

Structured logs written to:
- Console (real-time)
- `./logs/scraper.log` (rotating 5 files, 5MB each)

View logs:
```bash
tail -f logs/scraper.log
```

## Failure Artifacts

On error, captures to `./failures/`:
- `{timestamp}_{tender_id}.png` - Screenshot
- `{timestamp}_{tender_id}.html` - Modal HTML
- `{timestamp}_{tender_id}.log.json` - Error + console logs

## Configuration

Key timeout settings in `.env`:
```
MODAL_VISIBLE_TIMEOUT=5000      # Modal should appear
SPINNER_HIDE_TIMEOUT=10000      # Spinner should hide
DOM_STABLE_TIMEOUT=3000         # DOM should stabilize
DOM_MUTATION_QUIET_TIME=500     # No mutations for 500ms = stable
```

Retry settings:
```
MAX_CLICK_RETRIES=3
MAX_WAIT_RETRIES=3
MAX_PARSE_RETRIES=2
MAX_VALIDATION_RETRIES=2
```

## Production Guarantees

✅ **100% data correctness** - Every tender validated before saving  
✅ **Stale DOM detection** - Fingerprints detect reused modal content  
✅ **Identity matching** - Verifies correct tender loaded  
✅ **Restart-safe** - Idempotent with fingerprint-based deduplication  
✅ **Structured logging** - Complete audit trail  
✅ **Graceful recovery** - Automatic retry and recovery strategies  
✅ **Cloud-ready** - Supabase PostgreSQL backend scales automatically  

## Extension Points

The modular design allows easy extension:

- **Add parsers** in `core.js` (e.g., `parseEligibilitySection()`)
- **Add validators** in `core.js` (e.g., custom validation rules)
- **Add normalizers** in `core.js` (e.g., additional field normalization)
- **Change selectors** in `SELECTORS` object for portal UI changes
- **Adjust timeouts** in `.env` for portal performance variations
- **Custom queries** - Use Supabase REST API or JavaScript client

## Performance

- **Not optimized for speed** - Prioritizes correctness
- Processes ~1-2 tenders/minute (depends on server, modal rendering)
- Pause between tenders prevents server overload
- Memory efficient (one tender at a time)
- Supabase PostgreSQL handles unlimited concurrent reads

## Troubleshooting

### Supabase Connection Failed
- Verify `SUPABASE_URL` and `SUPABASE_KEY` in `.env`
- Check that table `tenders` exists in Supabase
- Ensure API keys have table read/write permissions

### Modal doesn't open
- Check `MODAL_VISIBLE_TIMEOUT` - increase if server slow
- Check CSS selectors in `SELECTORS.PREVIEW_MODAL`
- View screenshot in `./failures/` directory

### Stale DOM detected
- Increase `DOM_STABLE_TIMEOUT` or `DOM_MUTATION_QUIET_TIME`
- Check console logs for Angular errors

### Validation failed
- Check `./failures/` for HTML snapshot
- Verify required fields exist in modal
- Adjust field selectors if portal changed

### Recovery loop
- Manual intervention needed - check error logs
- Browser may need restart (set in code)
- Portal may have changed - update selectors

## Notes

- Portal uses AngularJS with reused Bootstrap modal
- Always re-locates row before click (rows may shift)
- Financial fingerprint prevents processing stale cached modal
- Supabase UPSERT uses `tender_id` as conflict key for idempotency
- Playwright handles dynamic DOM rendering correctly
- All data automatically converted to PostgreSQL types (JSONB for arrays)

## API Reference

### Core Functions

```javascript
// Database
await initDatabase()              // Connect to Supabase
await saveTender(tenderData)      // Save/update tender
await getTenderByFingerprint(fp)  // Check for duplicates
await closeDatabase()             // Cleanup

// Parsing
await parseGeneralSection(page)       // Extract tender metadata
await parseFinancialSection(page)     // Extract financial data
await parseDatesSection(page)         // Extract important dates
await parseAttachmentsSection(page)   // Extract document links

// Validation
await validateTenderData(data)    // Full validation
await validateIdentity(row, modal) // Identity verification

// Utilities
sanitizeText(text)                // Clean whitespace
normalizeAmount(amount)           // Convert to decimal
createFingerprint(financial)      // Generate MD5 fingerprint
```

## License

MIT
