# Brisbane Ferry Tracker - Project Guide for coding agents

This file is the canonical project guide for Claude Code and Codex. `CLAUDE.md` is only a pointer to it. Superseded design notes live in `docs/archive/`.

## Starplex

Enabling Starplex for a project includes its normal use of the developer's configured model providers to build and review that project's code and item context.

Every change an interactive agent makes in this project goes through the Starplex process, unless the developer specifically instructs otherwise for that change.

`starplex-setup.sh` at the repo root prepares a worktree: it checks for Node 22 and pnpm 12.14.0, runs `pnpm install --frozen-lockfile`, and installs Playwright's chromium only when `STARPLEX_SETUP_PLAYWRIGHT=1`. Running it again changes nothing tracked by git.

## Project Overview
This is a single-page application that displays real-time ferry departures between any two Brisbane ferry terminals. Users can select their origin and destination stops from all available ferry terminals. It combines static GTFS schedule data with real-time GTFS-RT updates to show accurate ferry times even when services aren't actively running.

## Current Deployment Status

### Primary Production Deployment: Vercel
**URL**: https://brisbane-ferry-tracker.vercel.app/
**Custom Domains**: 
- https://ferry.lifemap.au/
- https://www.brisbaneferry.com/
- ✅ **Full functionality** - Live tracking + schedule data
- ✅ **Real-time updates** via CORS proxy
- ✅ **GitHub-hosted schedule** loaded first (fast)
- ✅ **Automatic fallback** to local GTFS processing
- ✅ **Ferry details modal** with comprehensive information
- ✅ **Interactive map** with live ferry positions
- ✅ **Service filter buttons** in header bar (All/Express)
- ✅ **Dynamic stop selector** for any ferry terminal pair
- ✅ **GPS-based ferry direction** indicators on maps

### Schedule data CDN: GitHub Pages
**URL**: https://thebnut.github.io/brisbane-ferry-tracker/schedule-data/latest.json
- GitHub Pages is configured to serve the **`main` branch root** as-is. Its only job is to host the daily `schedule-data/latest.json` that every deployment (Vercel, custom domains, the iOS app) fetches.
- It is **not** a working deployment of the app: the root serves unbuilt Vite source. The old `gh-pages` build branch was retired in October 2026 (tagged `archive/gh-pages`).

## Key Architecture Decisions

### Progressive Loading Strategy
The app uses a two-stage loading approach for optimal user experience:
1. **Real-time data loads first** (fast) - Shows live ferries immediately
2. **Schedule data loads in background** (slow) - 30MB download that merges seamlessly

### Live Ferry Map
Interactive map showing real-time ferry positions:
- Uses Leaflet + React Leaflet for mapping
- Displays ferry locations from VehiclePositions GTFS-RT feed
- Shows only ferries traveling between Bulimba and Riverside
- Updates every 5 minutes with live data
- Visual indicators for Express (🚤) vs All-stops (🚢) services
- Popups show speed, occupancy, and next departure

### Data Sources
1. **Pre-processed Schedule Data** (Primary)
   - GitHub Pages hosted JSON (`https://thebnut.github.io/brisbane-ferry-tracker/schedule-data/latest.json`)
   - Generated daily at 3 AM Brisbane time via GitHub Actions, committed to `main`
   - ~3MB JSON covering ~48 hours of ferry departures for all terminals (vs 30MB raw GTFS)
   - Cached in localStorage for 24 hours
   - On localhost the Vite dev/preview server serves the repo's own `schedule-data/latest.json` at `/schedule-data/latest.json`

2. **Static GTFS Data** (`/api/gtfs-static`) - Fallback only
   - ZIP file containing full schedule (~30MB)
   - Used only if GitHub data unavailable
   - Processed client-side

3. **Real-time GTFS-RT Data** (`/api/gtfs-proxy`)
   - Protobuf format real-time updates
   - Shows only actively running services
   - Takes precedence over scheduled data when available
   - Loads immediately on app start

### Important Constants
```javascript
// Stop IDs (from TransLink GTFS)
STOPS = {
  bulimba: "317584",      // Bulimba ferry terminal
  riverside: "317590",    // Riverside ferry terminal  
  apolloRoad: "307147"    // Apollo Road (near Bulimba) - currently unused
}

// Route IDs
ROUTES = {
  expressCityCat: "F11",    // Express service
  allStopsCityCat: "F1"     // All-stops service
}

// GTFS-RT Occupancy Status Values
OCCUPANCY_STATUS = {
  0: 'Empty',
  1: 'Many seats available',
  2: 'Few seats available',
  3: 'Standing room only',
  4: 'Crushed standing room only',
  5: 'Full',
  6: 'Not accepting passengers'
}

// GTFS-RT Vehicle Status Values
VEHICLE_STATUS = {
  0: 'Approaching stop',
  1: 'Stopped at terminal',
  2: 'In transit'
}
```

Note: Real-time routes may have suffixes like "F11-4055", so we use `startsWith()` for matching.
Note: GTFS-RT may send numeric or string enum values - the app handles both formats.

### Dynamic Stop Selector
Users can now select any ferry terminal pair (not just Bulimba-Riverside):
- On first visit: Modal prompts to select origin and destination stops
- Selections persist in localStorage
- Only shows destinations with direct ferry connections from selected origin
- Settings gear icon allows changing stops anytime

### Critical Filtering Logic
The app filters departures to show ONLY ferries that actually travel between the selected terminals:

1. **Initial Filter**: Trip must contain BOTH selected stops
2. **Direction Filter**: For each departure, verify the ferry goes TO the other terminal
   - Origin departures: Must have destination AFTER current position
   - Destination departures: Must have origin AFTER current position

See `schedule-filtering-logic.md` for detailed explanation.

### State Management
- Uses React hooks (no Redux/Context needed)
- Custom `useFerryData` hook handles all data fetching and progressive loading
- Separate loading states for initial load vs schedule load
- Auto-refresh every 5 minutes + countdown timer every second
- **Two-tier state architecture for stop selections** - see `state-architecture.md` for details

### Styling
- Tailwind CSS v3 (not v4 - important for compatibility)
- Custom colors: golden, ferry-blue, charcoal, cream
- Responsive design with mobile-first approach

## Common Issues & Solutions

### Issue: Wrong branch for development
**Solution:** Always work on `develop` branch
```bash
git checkout develop
```

### Issue: No departures showing
**Causes:**
1. Outside service hours (check if showing scheduled times)
2. Incorrect stop/route filtering
3. CORS issues with API

**Debug:**
- Check console for filtering logs
- Verify GTFS data is being fetched
- Check if cached data exists in localStorage

### Issue: Localhost showing fewer departures than Vercel
**Cause:** Local `schedule-data/latest.json` is behind the daily GitHub Action commit.
**Solution:** `git pull` on `main` (or merge `main` into your branch). The Vite dev server serves the repo's `schedule-data/latest.json` directly at `/schedule-data/latest.json` (see the `serveLocalSchedule` plugin in `vite.config.js`), so there is no separate copy under `public/` to keep in sync. `public/schedule-data/` is gitignored and must not be recreated: anything there would be shipped in every deploy.
**Note:** `schedule-data/` keeps only the newest 7 dated snapshots plus `latest.json`; the processor prunes older ones each run (they remain in git history).

### Issue: Cache errors
**Solution:** Cache only processed departures, not raw GTFS data (30MB → 50KB)

### Issue: Slow initial load
**Solution:** Progressive loading - show live data immediately while schedule loads in background

### Issue: Wrong direction ferries showing
**Solution:** Check stop sequence to ensure ferry goes FROM current stop TO other terminal

### Issue: CORS errors on custom domain
**Solution:** Always use the proxy endpoint (`/api/gtfs-proxy`) for all deployments. The app now automatically uses the proxy to avoid CORS issues regardless of domain.

### Issue: Numeric enum values showing instead of text
**Solution:** Use `getOccupancyInfo()` and `getVehicleStatusInfo()` helper functions that handle both numeric and string enum values from GTFS-RT.

### Issue: LIVE tags not showing for non-Bulimba/Riverside routes
**Solution:** The app originally had hardcoded stop IDs. Now fixed to use dynamic selectedStops:
- `ferryData.js`: Uses `this.selectedStops` instead of hardcoded `STOPS.bulimba`/`STOPS.riverside`
- `staticGtfsService.js`: Accepts selectedStops parameter and uses it throughout
- Critical: Always pass selectedStops when calling `getScheduledDepartures()`

## Testing & Debugging

### Key Debug Points
1. `ferryData.js:filterRelevantTrips()` - Shows which trips pass initial filter
2. `ferryData.js:checkDestination()` - Shows direction filtering
3. `staticGtfsService.js:getScheduledDepartures()` - Shows static schedule processing

### Test Scenarios
1. Early morning (4-5 AM): Should show scheduled times
2. Peak hours: Should show mix of live and scheduled
3. Late night: Should show next day's first services
4. After 12:30 PM on mobile: Should default to inbound tab (return journey)
5. Click any departure: Should show detailed modal with all available info
6. Test with different stop pairs: Hawthorne-Riverside, Bulimba-Northshore Hamilton, etc.

### Local Development
```bash
npm run dev     # Starts on http://localhost:5173
npm run build   # Test production build
```

### API Testing
```bash
# Test real-time data
curl http://localhost:5173/api/gtfs-proxy?endpoint=TripUpdates

# Test static GTFS
curl http://localhost:5173/api/gtfs-static -o gtfs.zip
```

## Performance Considerations
1. Static GTFS ZIP is ~30MB - fetched once and cached
2. Schedule cache expires after 24 hours (but validates against GitHub's timestamp)
3. Real-time updates every 5 minutes
4. Countdown timers update every second (force re-render)

## Critical Implementation Notes

### Timezone Handling in Schedule Processor
**CRITICAL**: GTFS schedule times are in local timezone (Brisbane). When processing:
```javascript
// WRONG - causes 10-hour offset
const departureZoned = toZonedTime(departureDate, TIMEZONE);

// CORRECT - converts Brisbane time to UTC for storage
const departureUTC = fromZonedTime(departureDate, TIMEZONE);
```

### Cache Validation
Always check if GitHub has newer data before using cache:
- Compare `generated` timestamps between cache and GitHub
- Prevents users being stuck with buggy data for 24 hours
- Implemented in `staticGtfsService.getScheduledDepartures()`

## Deployment Architecture

### Data Flow
1. **Schedule Data**: GitHub Actions → commit to `main` → GitHub Pages (data CDN) → all deployments and the iOS app
2. **Live Data**: TransLink API → Vercel Proxy (`/api/gtfs-proxy`) → Vercel deployments and the iOS app (which calls www.brisbaneferry.com directly)

### GitHub Repository Structure
- **`main` branch**: Production code → Deploys to ferry.lifemap.au and www.brisbaneferry.com
- **`develop` branch**: Pre-production code → Deploys to brisbane-ferry-tracker.vercel.app
- **schedule-data/**: Updated daily by GitHub Action (on main branch)
- **schedule-processor/**: Node.js app that generates schedule JSON
- **.github/workflows/**: Runs daily at 3 AM Brisbane time

### Development Workflow
```bash
# Daily development (you should be on develop branch)
git checkout develop
git add .
git commit -m "Feature: description"
git push
# Auto-deploys to brisbane-ferry-tracker.vercel.app for testing

# Release to production
git checkout main
git merge develop
git push
# Auto-deploys to ferry.lifemap.au and www.brisbaneferry.com

# Return to development
git checkout develop
```

### Manual Deployment Commands (if needed)
```bash
# Deploy current branch to Vercel
vercel

# Deploy to production specifically
vercel --prod
```

### Environment URLs
| Environment | URL | Branch | Purpose |
|------------|-----|--------|---------|
| Production | https://ferry.lifemap.au<br>https://www.brisbaneferry.com | `main` | Live site for end users |
| Pre-production | https://brisbane-ferry-tracker.vercel.app | `develop` | Testing new features |
| Local Dev | http://localhost:5173 | `develop` | Active development |

### Key Differences Between Deployments
| Feature | Production (ferry.lifemap.au / brisbaneferry.com) | Pre-prod (vercel.app) | iOS app (Capacitor) |
|---------|-------------------------------|----------------------|--------------|
| Live ferry tracking | ✅ | ✅ | ✅ (via www.brisbaneferry.com proxy) |
| Live ferry map | ✅ | ✅ | ✅ |
| Schedule data | ✅ | ✅ | ✅ |
| CORS proxy | ✅ | ✅ | uses production's |
| Auto-refresh | ✅ | ✅ | ✅ |
| Branch | `main` | `develop` | `main` (built locally via `npm run ios:build`) |

## Recent Updates
1. **Dynamic Stop Selector** - Users can choose any ferry terminal pair
   - Modal on first visit to select origin/destination
   - Only shows destinations with direct connections
   - Settings gear to change stops anytime
   - Persists selection in localStorage
2. **Smart Cache Validation** - Prevents stale data issues
   - Checks GitHub's `generated` timestamp before using cache
   - Ensures users get bug fixes immediately (not after 24h cache expiry)
   - Falls back to cache if GitHub unavailable
3. **Ferry Details Modal** - Click/tap any departure to see comprehensive ferry information
   - Live position map (when GPS available)
   - Schedule vs actual times
   - Journey duration and delays
   - Occupancy and vehicle status
   - Keyboard accessible (ESC to close)
4. **GTFS-RT Enum Handling** - Proper display of numeric enum values:
   - Occupancy status (0-6): Empty, Many seats, Few seats, Standing room, etc.
   - Vehicle status (0-2): Approaching stop, Stopped at terminal, In transit
5. **Smart Mobile Tab Selection** - Automatically shows relevant direction based on time:
   - Before 12:30 PM: Shows "To [Destination]" (outbound)
   - After 12:30 PM: Shows "To [Origin]" (inbound)
6. **Custom Domain Support** - ferry.lifemap.au and www.brisbaneferry.com work with proper CORS handling
7. **Map Improvements**:
   - CartoDB Positron tiles for modern, minimal appearance
   - Removed river overlay for cleaner look
   - Map button in status bar
   - Hide button in map header
   - Smaller, cleaner ferry icons
8. **Mobile-Responsive Tabs** - Departure boards use tabs on mobile instead of stacking
9. **Previous Updates**:
   - Live Ferry Map with real-time positions
   - GitHub Pages Schedule Caching
   - Progressive Loading strategy
   - TripId-based Merging
   - "More..." Button (5 + 8 more)
   - Scheduled Time Display
   - Dynamic Status Messages
   - First-time Loading Message
   - Configurable Debug Logging

## Common Data Flow Issues & Solutions

### Issue: Scheduled Departures Not Showing Arrival Times
**Problem**: Scheduled ferries showed "Arrival time not available" instead of actual arrival times.

**Root Causes**:
1. **GitHub Schedule Data Structure**: The schedule processor generates ALL ferry departures for ALL stops without pre-calculating arrival times for specific stop pairs
2. **Missing Client-Side Processing**: The app was using raw GitHub data without:
   - Filtering for selected stops
   - Calculating arrival times from trip data
   - Verifying trips go between selected terminals
3. **Double Filtering**: After processing, ferryData.js was applying additional filtering that removed all scheduled departures

**Solution**:
1. **Added `processGitHubDepartures` method** in staticGtfsService.js:
   - Groups departures by tripId to find complete trips
   - Filters for selected stops and ferry routes
   - Finds destination stops and calculates arrival times
   - Only includes trips that go between selected terminals

2. **Skip Double Filtering** in ferryData.js:
   - Check if departures already have `direction` property (indicates processing)
   - Skip additional filtering for pre-processed departures

3. **GTFS Time Handling**:
   - GTFS uses "arrival_time" and "departure_time" fields
   - If arrival_time is missing, fall back to departure_time
   - For schedule data, arrival ≈ departure - 1 minute at ferry stops

**Key Learning**: When using pre-processed data (GitHub), ensure client-side processing matches what the GTFS fallback path does. Don't assume pre-processed data is ready to use directly.

### Ferry Data Status Levels
The app has three distinct data availability states for ferry departures, now clearly indicated by badge combinations:

1. **Scheduled Only**
   - Source: GTFS static schedule data
   - Shows: Planned departure/arrival times
   - Badges: "SCHEDULED" (gray)
   - No real-time updates

2. **Live (Schedule Updates Only)**
   - Source: GTFS-RT TripUpdates feed
   - Shows: Real-time departure delays/updates
   - Badges: "LIVE" (green with pulse) only
   - Has `isRealtime: true` but no GPS position
   - Common when ferry is at terminal or GPS unavailable

3. **Live (Full GPS Tracking)**
   - Source: GTFS-RT TripUpdates + VehiclePositions feeds
   - Shows: Everything above PLUS:
     - Live position on map
     - Current speed
     - Occupancy status
     - Vehicle status (approaching/stopped/in transit)
   - Badges: "LIVE" (green with pulse) + "GPS" (green with pulse, location icon)
   - Has both `isRealtime: true` AND `position` data

**Badge Logic**:
- "LIVE" badge: Appears when `departure.isRealtime === true` (real-time schedule updates)
- "GPS" badge: Appears when `hasLiveData === true` (GPS position available)
- Both badges can appear independently, providing clear visibility into data availability
- GPS-dependent features (map, speed, occupancy) only show when GPS badge is present

## Puppeteer MCP Testing Notes

### Selector Syntax
When using Puppeteer MCP commands, note these selector limitations:
- ❌ Pseudo-selectors like `:has-text()` or `:contains()` don't work
- ❌ jQuery-style selectors are not supported
- ✅ Use standard CSS selectors or evaluate scripts to find elements by text

### Working Examples
```javascript
// Finding elements by text content
const button = Array.from(document.querySelectorAll('button')).find(btn => 
  btn.textContent.includes('Cancel')
);

// Clicking multiple elements
const moreButtons = Array.from(document.querySelectorAll('button')).filter(btn => 
  btn.textContent.includes('More')
);
moreButtons.forEach(btn => btn.click());
```

### Browser Context Issues
- The browser frame can become detached after navigation errors
- Solution: Pass empty `launchOptions: {}` to restart the browser context
- Example: `mcp__puppeteer__puppeteer_navigate` with `launchOptions: {}`

## Current App Status (January 2025)

### Latest Features
1. **Date Display for Tomorrow's Departures** (January 2025)
   - Shows (DD/MM) in orange after time for next-day services
   - Helps prevent confusion for late-night ferry services
   - Applied to DepartureItem, FerryDetailsModal, and FerryMap
   - Uses Australian date format

2. **Clean Stop Names** (January 2025)
   - Removed "ferry terminal" from all stop name displays
   - Departure board headers: "Riverside → Hawthorne" instead of "Riverside ferry terminal → Hawthorne ferry terminal"
   - Mobile tab headers: "To Riverside" instead of "To Riverside ferry terminal"
   - Navigation bar already had this implemented

3. **Service Filter in Header** (January 2025)
   - All Services and Express filter buttons moved to header bar
   - Buttons match Map/Refresh button styling
   - Conditionally hidden when no express services available
   - Improves content area clarity and maintains filter visibility while scrolling

4. **Ferry Vessel Names** (January 2025)
   - Displays human-readable vessel names (e.g., "Mooroolbin II")
   - Extracted from vehicle ID by taking last segment after underscore
   - Preserves Roman numerals in uppercase

5. **Enhanced Status Badges** (January 2025)
   - Separate LIVE and GPS badges for clarity
   - LIVE badge: Real-time schedule updates available
   - GPS badge: Live position tracking available
   - Both can appear independently

### UI/UX Improvements
- **Header Bar**: Compact design with Last Updated, service filters, Map, and Refresh
- **Mobile Responsive**: Filter buttons scale appropriately on small screens
- **Clean Interface**: Removed redundant "ferry terminal" text throughout
- **Smart Visibility**: UI elements hide when not relevant (e.g., no express services)
- **Progressive Enhancement**: Core functionality works even without all data sources

## Recent UI/UX Updates (January 2025)

### Ferry Details Modal Simplification
1. **Removed Live Information Section**
   - Eliminated separate Speed, Occupancy, and Status display
   - Cleaner, more focused interface
   - Less redundant information

2. **Updated Vehicle Display**
   - Removed "Trip #" from header
   - New format: "Vehicle: [name] | [status]"
   - Status integrated inline with vehicle name
   - Example: "Vehicle: Meeandah | In Transit"

### Map Marker Updates
1. **Removed Directional Arrows**
   - Ferry markers now show as simple pulsing dots
   - No bearing/rotation indicators
   - Cleaner, less cluttered map appearance
   
2. **Visual Design**
   - Pulsing animation every 2 seconds
   - Red dots for express ferries
   - Teal dots for all-stops ferries
   - White borders with drop shadows
   - Consistent design across main map and detail map

### Time Display Improvements
1. **Hour Display for Long Countdowns**
   - Ferries > 60 minutes away show hours (e.g., "in 1 hr 28 mins")
   - Cleaner display for ferries > 1 hour away (no countdown shown)
   - Journey times in modal also show hours when applicable

2. **Mobile Text Clipping Fix**
   - Scheduled time moved to separate line to prevent clipping
   - Format: "Scheduled: X:XX PM" on its own line
   - Better readability on small screens

3. **Departure Item Alignment**
   - Fixed vertical misalignment between columns on desktop
   - Added minimum height (`min-h-[6rem]`) to all departure items
   - Consistent spacing with invisible placeholder for scheduled time
   - Removed occupancy status display for cleaner interface
   - Moved delay information to right side

4. **Stop Selector Modal Improvements**
   - Orange theme matching app design
   - Removed "ferry terminal" from stop names
   - Added ferry emoji (🛥️) to header
   - Improved focus states and animations

5. **"On Time" Status**
   - Shows "Sched Dept: [time]" for real-time ferries with no delay (January 2025)
   - Previously showed "On time" - changed to show scheduled departure time
   - Helps passengers know when ferry will depart even if it arrives early
   - Falls back to "On time" only if scheduled time unavailable

### Logo and Branding Updates
1. **New Logo**: BrisbaneFerry Departure Boards
   - Replaced old logo with bf.com_logo.png
   - Significantly larger display (h-16 md:h-28)
   - Left-aligned positioning
   - Removed separate "Brisbane Ferry Tracker" text
   - Compact header with minimal padding (py-1)

2. **Mobile Logo Handling**
   - Added max-width constraint to prevent squishing
   - Responsive sizing: smaller on mobile (h-16) vs desktop (h-28)

### Developer Features
1. **URL Parameter for GitHub Data**
   - Add `?useGitHub=true` to use production data on localhost
   - Helps test with latest schedule without modifying code
   - Console logging shows which data source is active

2. **Return Leg Focus Feature** (Removed but documented)
   - Previously auto-switched to inbound tab after 12:30 PM
   - Removed January 2025 based on user feedback
   - Full implementation details in `returnLegFocus.md`
   - Can be reimplemented as user-configurable option

3. **Remember Selection Toggle Persistence** (Fixed January 2025)
   - Issue: Toggle state wasn't persisting across page reloads
   - Solution: Store the preference itself in localStorage
   - Modal shows if: no saved stops OR remember preference is false
   - When remember is turned OFF, also clears reverse preference
   - Consistent behavior with both toggle states now persisting

4. **Dropdown Headers for Quick Stop Changes** (Added January 2025)
   - **Desktop**: Origin and destination shown as dropdowns in board headers
   - **Mobile**: Dropdowns replace tabs, with switch direction button (⇄)
   - **Temporary selections**: Changes via dropdowns don't persist if "Remember selection" is ON
   - **Validation**: Destinations update based on selected origin
   - **Components**:
     - `StopDropdown`: Reusable styled dropdown component
     - `BoardHeader`: Desktop header with two dropdowns
     - `MobileBoardHeader`: Mobile header with dropdowns and switch button
   - **State Management**: `temporaryStops` state tracks session-based selections (see `state-architecture.md`)

## Important Implementation Details

### Mobile Tab Behavior
- Always defaults to outbound (first departure board)
- No automatic switching based on time of day
- Users can manually switch between tabs

### Stop Name Cleaning
- `cleanStopName()` function removes " ferry terminal" suffix
- Applied consistently across:
  - DepartureBoard headers
  - StopSelectorModal dropdowns and preview
  - Mobile tab headers

### Countdown Timer Logic
```javascript
// Don't show countdown for trips more than 1 hour away
if (minutesUntil > 60) return null;
```

### Status Display Priority
1. If not real-time: Show invisible placeholder
2. If real-time with delay: Show "Scheduled: X:XX PM"
3. If real-time without delay: Show "Sched Dept: X:XX PM" (shows scheduled departure time)
4. If real-time but no scheduled time available: Show "On time"

## Future Enhancements to Consider
1. Service alerts integration
2. Walking time to terminal
3. Favorite routes
4. Push notifications for imminent departures
5. Historical reliability data
6. User settings/preferences modal
7. Reimplement return leg focus as optional feature
8. Dark mode support
9. PWA capabilities for offline access
10. Trip planning (multi-stop journeys)

## Transit platform monorepo (in progress, October 2026)

The transit platform (`docs/architecture/transit-architecture.md`) is being built **additively** in this repo:

- `pnpm-workspace.yaml` covers `packages/*`, `apps/*`, `services/*` and `pipeline`. Use pnpm (12.x) there:
  `pnpm install`, then `pnpm mono:typecheck|lint|test|build` from the root.
- The **legacy ferry app at the repo root still uses npm** (`package-lock.json`); `vercel.json` pins
  `installCommand: npm install` so Vercel keeps building it exactly as before. Don't add a `workspaces` field to the
  root `package.json`, and keep both lockfiles in sync when root dependencies change.
- Turborepo is deferred until the root moves into `apps/ferry` (hosting phase): turbo refuses a repo with both
  npm and pnpm lockfiles. Until then the `mono:*` scripts use `pnpm -r`.
- Workspace code uses TypeScript and Biome (`biome.json`); the root ESLint config ignores the workspace dirs.
- Each production release adds one entry to the top of `packages/ui/src/changelog.ts`, the public "What's new" page
  (`/whats-new` in every app): plain-English, rider-facing and public-safe.

### `/v1` data-source flag (legacy app, default OFF)
`src/utils/dataSource.js` decides per page load whether the board reads departures and vehicles from the transit
API's `/v1/ferry/...` endpoints instead of the GitHub schedule + `/api/gtfs-proxy`:
- `?dataSource=v1` (or `=legacy`) in the URL, sticky for the tab via sessionStorage.
- `VITE_FERRY_DATA_SOURCE=v1` at build time turns it on for everyone.
- `VITE_FERRY_V1_PERCENT` (0-100, default 0) rolls it out to a stable bucket of users (random id in localStorage).
- `VITE_TRANSIT_API_BASE` overrides `https://bft-api.brisbanetransit.workers.dev`. A different host must be added to
  `connect-src` in both `vercel.json` and the CSP meta in `index.html`.
- Rollback = unset the env vars. Any `/v1` error, an `rtState` other than live/stale, or an empty board falls back
  to the legacy path for that refresh. A chosen "Depart from" time always uses the legacy path.
- The mapper is `src/services/v1Mapper.js`, tested by `npm test` (plain `node:test`, `scripts/test/`).
