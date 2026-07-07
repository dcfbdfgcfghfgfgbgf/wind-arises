# Bihar eProcurement Scraper

Production-grade Playwright scraper for the Bihar eProcurement Portal with advanced AngularJS modal handling, stale DOM detection, and robust error recovery.

## Architecture

**Only 2 source files:**

1. **core.js** - Unified module with:
   - Configuration management
   - CSS selectors
   - Winston logger
   - SQLite database (schema, CRUD)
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

```bash
npm install
cp .env.example .env
```

Edit `.env` to customize timeouts, retry counts, and paths.

## Usage

```bash
npm start
```

The scraper will:
1. Extract tender listing
2. Build work queue with tender identities
3. Open each tender's preview modal
4. Validate that correct tender loaded (identity matching)
5. Parse all sections (general, financial, dates, attachments)
6. Validate data completeness
7. Save to SQLite database
8. Close modal and move to next tender

## Database

SQLite schema includes:
- tender_id (unique)
- reference_number, nit_number, department
- financial data (EMD, fees, bid value)
- dates (submission start/end, opening)
- attachments (JSON array)
- fingerprint (for duplicate detection)
- raw_data (JSON for debugging)

Access with:
```bash
sqlite3 tenders.db
SELECT * FROM tenders;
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

✅ **100% data correctness** - Every tender is validated before saving  
✅ **Stale DOM detection** - Fingerprints detect reused modal content  
✅ **Identity matching** - Verifies correct tender loaded  
✅ **Restart-safe** - Idempotent with fingerprint-based deduplication  
✅ **Structured logging** - Complete audit trail  
✅ **Graceful recovery** - Automatic retry and recovery strategies  

## Extension Points

The modular design allows easy extension:

- **Add parsers** in `core.js` (e.g., `parseEligibilitySection()`)
- **Add validators** in `core.js` (e.g., custom validation rules)
- **Add normalizers** in `core.js` (e.g., additional field normalization)
- **Change selectors** in `SELECTORS` object for portal UI changes
- **Adjust timeouts** in `.env` for portal performance variations

## Performance

- **Not optimized for speed** - Prioritizes correctness
- Processes ~1-2 tenders/minute (depends on server, modal rendering)
- Pause between tenders prevents server overload
- Memory efficient (one tender at a time)

## Troubleshooting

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
- Database uses UNIQUE constraint on tender_id for idempotency
- Playwright handles dynamic DOM rendering correctly
