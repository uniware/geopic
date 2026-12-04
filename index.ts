/**
 * Copyright (c) Lucian Wischik
 * Copyright (c) 2026 Yao Andrew Zhao
 */

/**
 * This single-page html+js app combines your OneDrive photos with an embedded Google Map.
 * Each photo with known latitude and longitude is shown as a "AdvancedMarkerElement" on the google map,
 * and it uses google's MarkerClusterer to group them together if there are too many.
 * If you click on a cluster, then each individual matching thumbnail will be shown below the map.
 * A sidebar includes a date-range filter, and freeform text filter.
 * 
 * For scanning, we expect about 30-40 top-level folders with 20-40 subfolders within each one.
 * It takes OneDrive about about 1s to retrieve a folder's child listing.
 */

// Google Maps type imports
/// <reference types="google.maps" />
import { indexImpl, GeoData, asClusters, GeoItem, boundsForDateRange, Filter, numToDate, isValidCachedGeoData, cleanupOldCacheFiles } from './geoitem.js';
import { authFetch, dbGet, dbPut, escapeHtml, exchangeCodeForToken, FetchError, GRAPH_SCOPES, indefinitelyRetryOn429, myFetch, noRetryOn429 } from './utils.js';
import { Histogram } from './histogram.js';
import { ImgPool, MarkerPool } from './pools.js';
import { Overlay } from './overlay.js';
import { CLIENT_ID } from './config.js';

/**
 * ONEDRIVE INTEGRATION AND CREDENTIALS: CODE FLOW WITH PKCE
 * 1. The user navigates to "index.html" and we offer a login button, which they click.
 * 2. We locally invent a challenge and verifier. We store the verifier in sessionStorage,
 *    and redirect the user to a Microsoft-owned signin page with that challenge.
 *    Upon signin, they get redirected back to this page "index.html" but with ?code=...
 * 3. We redeem that code into an access token and refresh token, by making a fetch call
 *    (not a redirect) to a Microsoft endpoint, sending the code and the verifier.
 *    At this point we'll remove the verifier from sessionStorage.
 * 4. We store the access_token in localStorage, and use it any time we want to make a request.
 * 5. We also store the refresh_token in localStorage. If we ever find that the access
 *    token is expired (typically because we get back a 401 Unauthorized response)
 *    then we make another fetch call to a Microsoft endpoint to get another
 *    access token and refresh token, which we again store in localStorage.
 * 6. If ever a user visits index.html again and we have access_token in localStorage,
 *    we'll try it! and if that doesn't work, we'll try to refresh it.
 *    If the refresh has been revoked, then we remove both from localStorage.
 */
localStorage.setItem('client_id', CLIENT_ID);

// Following are initialized in onBodyLoad()
let MAP: google.maps.Map;
let MARKER_POOL: MarkerPool;
let IMG_POOL: ImgPool;
let OVERLAY: Overlay;
let HISTOGRAM: Histogram;
let TEXT_FILTER: HTMLInputElement;

// The items that histogram/map should work off. This is typically a copy of the local cache,
// set only once during onLoad. But during photo indexing it gets updated through the
// course of indexing. It's undefined if there's no local cache and indexing hasn't start.
let g_geoData: GeoData | undefined;

// This is the filter that's implied by the current filter controls. It gets updated
// in response to user actions, by installHandlers. It gets read by showCurrentGeodata.
let g_filter: Filter = { dateRange: undefined, text: undefined };

/**
 * Reports a Google Analytics event, if index.html set up window.gtag (it does only when config has a GA_MEASUREMENT_ID);
 * otherwise a no-op. Side effect: a request to Google. Never pass personal data (email, names, file names, ids) here.
 */
function track(name: string, params?: Record<string, string | number>): void {
    (window as unknown as { gtag?: (command: 'event', name: string, params?: Record<string, string | number>) => void }).gtag?.('event', name, params);
}

// Shown in place of a thumbnail we couldn't fetch (see thumbnail() in showCurrentGeodata): a grey generic-picture icon.
// Inline, so displaying it never needs a network request.
const PLACEHOLDER_THUMBNAIL = 'data:image/svg+xml,' + encodeURIComponent(
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><rect width='24' height='24' fill='#ddd'/>`
    + `<circle cx='16' cy='8' r='2' fill='#999'/><path d='M4 18l5-7 4 5 2.5-3 4.5 5z' fill='#999'/></svg>`);

/**
 * Sets up authentication and UI.
 * - If we have local cache of geoData, we set up map, thumbnails, histogram
 * - If we have a ?code= param from OAuth2 redirect, we redeem it for tokens and proceed.
 * - We attempt to fetch the Photos folder, to learn if the access_token is valid or can
 *   be refreshed, and if the local cache is up to date.
 * - We display instructions based on login and staleness.
 */
export async function onBodyLoad(): Promise<void> {
    const params = new URLSearchParams(new URL(location.href).search);
    const code = params.get('code');
    const state = params.get('state');
    if (code || state) window.history.replaceState(null, '', window.location.pathname);

    MAP = (document.getElementById("map")! as google.maps.MapElement).innerMap;
    MARKER_POOL = new MarkerPool(MAP, await google.maps.importLibrary("marker") as google.maps.MarkerLibrary);
    IMG_POOL = new ImgPool(document.getElementById('thumbnails-grid')!);
    OVERLAY = new Overlay();
    HISTOGRAM = new Histogram(document.getElementById("histogram-container")!);
    TEXT_FILTER = document.getElementById('text-filter') as HTMLInputElement;

    // Set up map, thumbnails, histogram
    g_geoData = await dbGet<GeoData>();
    if (g_geoData && g_geoData.id === 'sample-data' && (code || localStorage.getItem('access_token'))) g_geoData = undefined;
    await installHandlers();
    showCurrentGeodata();

    // Process OAuth code if present
    if (code) {
        const code_verifier = sessionStorage.getItem('code_verifier')!;
        sessionStorage.removeItem('code_verifier');
        const r = await exchangeCodeForToken(CLIENT_ID, code, code_verifier);
        if (r instanceof FetchError) {
            console.error(r.message);
        } else {
            localStorage.setItem('access_token', r.accessToken);
            localStorage.setItem('refresh_token', r.refreshToken);
            track('login', { method: 'Microsoft' }); // GA's recommended event name: counts new sign-ins
        }
    }

    // Attempt to get Pictures metadata (so validating access token) and validate local cache. Outcomes:
    // - (!accessToken, !geoData, !status) -- user is signed out, no geo data
    // - (!accessToken, geoData, !status) -- user is signed out, geo data from local, we don't know if it's fresh or stale
    // - (accessToken, !geoData, !status) -- user is signed in but no geo data has ever been indexed
    // - (accessToken, geoData, fresh|stale) -- user is signed in, geo data from most recent onedrive indexing
    document.getElementById('instructions')!.innerHTML = '<span class="spinner"></span> checking OneDrive for updates...';
    const r = await authFetch('https://graph.microsoft.com/v1.0/me/drive/special/photos?select=size', noRetryOn429);
    const photosDriveItem = r.ok ? await r.json().catch(() => undefined) : null;
    if (photosDriveItem) track('signed_in_visit'); // a page load by someone signed in with a working token
    const status = photosDriveItem && g_geoData ? (g_geoData.size === photosDriveItem.size ? 'fresh' : 'stale') : undefined;
    instruct(status);

    // Initial action
    const accessToken = localStorage.getItem('access_token');
    if (accessToken && state === 'index') {
        onIndexClick();
    } else if (!accessToken && !g_geoData) {
        const r = await myFetch('./sample.json', noRetryOn429); // served alongside index.html by our own deployment
        // A malformed or truncated body would otherwise make r.json() throw and abort onBodyLoad part-way, or
        // install something that isn't GeoData as g_geoData. Either way we just log and carry on with no data.
        // A failed read or parse resolves to its Error (which JSON can never produce), so the log can tell the two apart.
        const sample: unknown = r.ok ? await r.json().catch((e: unknown) => e) : undefined;
        if (isValidCachedGeoData(sample)) {
            g_geoData = sample;
            dbPut(g_geoData);
            instruct(status);
            showCurrentGeodata();
        } else {
            const why = !r.ok ? ` - ${await r.text()}` : sample instanceof Error ? `, but reading the body failed: ${sample}` : ', but body is not valid GeoData';
            console.error(`Couldn't load sample data: HTTP ${r.status}${why}`);
        }
    }
}


/**
 * INTERACTION DESIGN PRINCIPLES
 * 
 * This model defines the interaction between the map, histogram and text-filter. These are the principles:
 * 1. All three surfaces (map, histogram, filter-text) are places where the user does filtering work.
 *    The user's work on the map is pan/zoom to find an area. The work on the histogram is making/adjusting
 *    a selection (not pan/zoom). The work on the text is typing a search term. They often iterate through
 *    all three forms of work.
 * 2. We must never erase a user's work. However, we deem that when the user releases their mouse button
 *    in the click-drag act of making a histogram selection, then the user has themself erased their map
 *    work of panning/zooming.
 * 3. We will strive to "autosuggest" a user's next iteration of filtering work, a way of offering context or suggestions.
 *    If the user pans/zooms the map, the context/suggestion we make is to pan/zoom the histogram to the smallest
 *    time range that contains all photos in the map viewport. If the user makes a selection on the histogram,
 *    the context/suggestion we make is to pan/zoom the map to contain all the photos in the selection.
 *    However, we don't use the text box as a place to provide context, and we don't offer context/suggestions
 *    in response to the user typing in the text box, since that's not a reliable enough signal.
 * 4. The histogram will always offer full context: if the user zooms out far enough, they'll see every photo in
 *    the database represented in the histogram. It uses color: grey for all photos, but blue if a photo is
 *    within the current map viewport, and yellow if it matches a filter.
 * 5. The map will offer only filtered results: it will only show photos that (1) are within map bounds, (2)
 *    pass the histogram selection filter if any, (3) pass the text filter if any.
 * 6. We prioritize simplicity and predictability. We avoid creating novel non-standard interactions on the
 *    map (like drawing a map selection box). We think that selecting in the histogram is familiar, much like
 *    selecting text in a text editor.
 * 7. We might choose to have have additional context: "Geopic. 65500 photos (5 visible, 100 hidden)". These
 *    numbers are already implied by the histogram when fully zoomed out, but might be useful. We'll place
 *    them for now along with the title at the top left of the page.
 *
 * From these principles we derive that there must be two modes!
 * 1. Map-led exploratory mode. This is defined as whenever the histogram lacks a selection. The user will
 *    be panning and zooming the map. We will autosuggest by panning/zooming the histogram to encompass all
 *    items in the map viewport. Data-flow is one-way `map -> histogram`. Note that if the user pans/zooms
 *    the histogram in this mode, that is considered a temporary inspection rather than work, and will be
 *    lost next time the user pans/zooms the map. When the user makes a selection, we enter filtering mode.
 * 2. Filtering mode. This is defined as whenever the histogram has a selection. The user will be adjusting
 *    the selection and panning/zooming the map. We will autosuggest by automatically panning/zooming the
 *    map to match the selection, dataflow `histogram -> map`, but we can only do this up until the user's
 *    first pan/zoom of the map, after which point we can't automatically move it, dataflow `none`. When the
 *    user deselects their selection, we revert to map-led exploratory mode. We'll introduce one minor nit
 *    here. You might think that  by reverting to map-led exploratory mode then the histogram should
 *    automatically pan/zoom to reflect what's in the viewport. But that's not right, because it wouldn't
 *    be the right opportunity to make an autosuggestion. We'll only make this autosuggestion in response
 *    to the user's first pan/zoom of the map. This will also feel less jarring.
 * 3. Changes to the text filter will not influence either form of autosuggestion. That's because while I
 *    trust that date and geolocation of photos are universal and continuous properties, I think that text
 *    terms are sparse and discontinuous. When a text filter is cleared, all that does is remove yellow
 *    highlights from the histogram and show more photos on the map; it doesn't alter the histogram or map.
 *
 * USER SCENARIOS
 * 
 * These scenarios are used to test the robustness of the interaction model. They focus on the user's goal
 * and mental model, not the implementation.
 * - Scenario 1: The "Reminiscing" Query.
 *   - Goal: "We were just talking about our trip to Italy. I want to pull up the photos from that trip to show everyone."
 *   - User Intent: The user thinks of an event as a whole ("Italy trip"). They want to see all photos associated with it,
 *     likely starting with a location they remember.
 * - Scenario 2: The "Specific Moment" Hunt.
 *   - Goal: "I'm looking for that one photo of the sunset over the Grand Canyon. I think we were there in the fall of 2021."
 *   - User Intent: The user has a specific image in mind and uses partial information (a famous place, an approximate time)
 *     to narrow the search.
 * - Scenario 3: The "Rediscovery" Journey.
 *   - Goal: "We stopped at a beautiful little town on our drive through the Alps a few years ago, but I can't remember its name.
 *     I want to trace our route to find it."
 *   - User Intent: The user's memory is spatial and sequential. They want to follow a path and browse visually to jog their memory.
 * - Scenario 4: The "Then and Now" Comparison.
 *   - Goal: "I want to find a photo of our house right after we bought it, and another one from this year to see how the
 *     garden has changed."
 *   - User Intent: The user needs to isolate a single location and then pinpoint two distinct moments in time associated with it.
 */
async function installHandlers(): Promise<void> {
    // INVARIANT: userHasMapWork is true iff the user's most recent pan/zoom of the map happened while a histogram
    // selection existed, i.e. the user has done map work in filtering mode, which autosuggest must not override.
    let userHasMapWork = false;
    // INVARIANT: boundsChangedByCode is true from when we call fitBounds for an autosuggestion until whichever comes
    // first: the map next goes idle, or the user next starts interacting with the map. While true, bounds changes are
    // attributed to our code, not to the user. The second exit matters because 'idle' isn't guaranteed to follow a
    // fitBounds that leaves the bounds unchanged, and because the user may grab the map mid-animation; without it,
    // the flag could stay stuck and swallow the user's real map work.
    let boundsChangedByCode = false;

    MAP.addListener('bounds_changed', () => {
        if (!g_geoData) return;
        if (!boundsChangedByCode) userHasMapWork = Boolean(g_filter.dateRange); // upholds the userHasMapWork invariant
        showCurrentGeodata();
    });

    MAP.addListener('idle', () => boundsChangedByCode = false);
    // Capture phase on the <gmp-map> host, so we see these before the map (or a marker) handles them, even though
    // they originate inside its shadow DOM. Covers drag, click-to-zoom on markers, scroll-zoom, zoom buttons, keyboard.
    for (const type of ['pointerdown', 'wheel', 'keydown']) {
        document.getElementById('map')!.addEventListener(type, () => boundsChangedByCode = false, { capture: true });
    }

    const DATE_RANGE_LABEL = document.getElementById('date-range-label')!;
    HISTOGRAM.onSelectionChange = (selection, isFinal): void => {
        if (!g_geoData) return;
        g_filter.dateRange = selection;
        // selection.end is the last selected day itself (inclusive, per the Filter.dateRange invariant),
        // so both dates below are shown as inclusive endpoints. timeZone:'UTC' per the Numdate invariant.
        DATE_RANGE_LABEL.style.display = selection ? 'block' : 'none';
        if (selection) {
            const [start, end] = [numToDate(selection.start).toLocaleDateString(undefined, { timeZone: 'UTC' }), numToDate(selection.end).toLocaleDateString(undefined, { timeZone: 'UTC' })];
            DATE_RANGE_LABEL.textContent = start === end ? start : `${start} – ${end}`;
        }
        // Filtering-mode autosuggest: fit the map to the selection, unless the user has map work to preserve.
        // Only once the user has finished adjusting the selection (isFinal), else the map would jump on every
        // mouse-move of a drag. We always showCurrentGeodata() ourselves rather than relying on fitBounds to
        // trigger 'bounds_changed', since a fitBounds that leaves the bounds unchanged triggers nothing.
        const newBounds = isFinal && g_filter.dateRange && !userHasMapWork ? boundsForDateRange(g_geoData, g_filter.dateRange) : undefined;
        if (newBounds) {
            boundsChangedByCode = true; // establishes the boundsChangedByCode invariant: this move is ours, not the user's
            MAP.fitBounds(new google.maps.LatLngBounds(newBounds.sw, newBounds.ne));
        }
        showCurrentGeodata();
    };

    // As the user types, that contributes to a text filter.
    // If the user accepts a place suggestion, that zooms to the map and erases the filter
    // (i.e. we treat text/places as a way to navigate, not as a way to filter).
    // If they type more, that goes back to being a text filter.

    /**
     * google.maps.places.Autocomplete (the widget that used to enhance TEXT_FILTER directly with its
     * own built-in dropdown) is a legacy API no longer available to new Google Cloud projects, so
     * place-navigation is reimplemented here on the newer, non-UI AutocompleteSuggestion data API:
     * we fetch predictions ourselves and render them into #place-suggestions, a plain sibling <div>
     * of TEXT_FILTER (see index.html) that we show/hide/populate by hand.
     */
    const placesLibrary = await google.maps.importLibrary("places") as google.maps.PlacesLibrary;
    const SUGGESTIONS = document.getElementById('place-suggestions')!;
    // INVARIANT: sessionToken is set while a suggestions dropdown is open (or about to be), and
    // cleared once a place is selected (a fresh fetchFields call concludes the billing session) or
    // the filter text is cleared. currentPredictions/highlightedIndex describe what's currently shown.
    let sessionToken: google.maps.places.AutocompleteSessionToken | undefined;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    let currentPredictions: google.maps.places.PlacePrediction[] = [];
    let highlightedIndex = -1;

    function hidePlaceSuggestions(): void {
        SUGGESTIONS.style.display = 'none';
        SUGGESTIONS.innerHTML = '';
        currentPredictions = [];
        highlightedIndex = -1;
    }

    function highlightPlaceSuggestion(): void {
        Array.from(SUGGESTIONS.children).forEach((el, i) => el.classList.toggle('highlighted', i === highlightedIndex));
    }

    function renderPlaceSuggestions(predictions: google.maps.places.PlacePrediction[]): void {
        currentPredictions = predictions;
        highlightedIndex = -1;
        if (predictions.length === 0) { hidePlaceSuggestions(); return; }
        SUGGESTIONS.innerHTML = predictions.map((p, i) => `<div class="place-suggestion" data-index="${i}">${escapeHtml(p.text.text)}</div>`).join('');
        SUGGESTIONS.style.display = 'block';
        Array.from(SUGGESTIONS.children).forEach((el, i) => el.addEventListener('click', () => selectPlaceSuggestion(predictions[i])));
    }

    async function selectPlaceSuggestion(prediction: google.maps.places.PlacePrediction): Promise<void> {
        const place = prediction.toPlace();
        await place.fetchFields({ fields: ['location', 'viewport'] });
        sessionToken = undefined; // the billing session concludes once fetchFields is called
        hidePlaceSuggestions();
        // Navigating to a place is the user's own map work: the input came from the text box, not the map, so
        // we end boundsChangedByCode ourselves (per its invariant) in case an autosuggest move is still in flight.
        boundsChangedByCode = false;
        if (place.location) {
            MAP.setCenter(place.location);
            if (place.viewport) MAP.fitBounds(place.viewport);
            else MAP.setZoom(14);
        }
        TEXT_FILTER.value = '';
        TEXT_FILTER.dispatchEvent(new Event('input'));
    }

    function onPlaceSuggestionsKeydown(e: KeyboardEvent): void {
        if (e.key === 'Escape' && TEXT_FILTER.value) {
            TEXT_FILTER.value = '';
            TEXT_FILTER.dispatchEvent(new Event('input'));
        } else if (e.key === 'ArrowDown' && currentPredictions.length > 0) {
            e.preventDefault();
            highlightedIndex = Math.min(highlightedIndex + 1, currentPredictions.length - 1);
            highlightPlaceSuggestion();
        } else if (e.key === 'ArrowUp' && currentPredictions.length > 0) {
            e.preventDefault();
            highlightedIndex = Math.max(highlightedIndex - 1, 0);
            highlightPlaceSuggestion();
        } else if (e.key === 'Enter' && highlightedIndex >= 0 && highlightedIndex < currentPredictions.length) {
            e.preventDefault();
            selectPlaceSuggestion(currentPredictions[highlightedIndex]);
        }
    }

    function onFilterTextChangedForPlaceSuggestions(value: string): void {
        clearTimeout(debounceTimer);
        const text = value.trim();
        if (!text) { hidePlaceSuggestions(); sessionToken = undefined; return; }
        debounceTimer = setTimeout(async () => {
            if (!sessionToken) sessionToken = new placesLibrary.AutocompleteSessionToken();
            const { suggestions } = await placesLibrary.AutocompleteSuggestion.fetchAutocompleteSuggestions({
                input: value,
                includedPrimaryTypes: ['country', 'locality', 'point_of_interest'],
                sessionToken,
            });
            if (TEXT_FILTER.value.trim() !== text) return; // stale response - the filter text has since changed again
            renderPlaceSuggestions(suggestions.map(s => s.placePrediction).filter((p): p is google.maps.places.PlacePrediction => p !== null));
        }, 250);
    }

    // Attached only now that everything the closures reference above (SUGGESTIONS, placesLibrary,
    // the functions themselves) is fully initialized - these must not run any earlier, since
    // importLibrary("places") above is itself asynchronous.
    TEXT_FILTER.addEventListener('input', () => {
        if (!g_geoData) return;
        const text = TEXT_FILTER.value.trim().toLowerCase();
        g_filter.text = text ? text : undefined;
        TEXT_FILTER.classList.toggle('filter-glow', Boolean(g_filter.text));
        showCurrentGeodata();
        onFilterTextChangedForPlaceSuggestions(TEXT_FILTER.value);
    });
    TEXT_FILTER.addEventListener('keydown', onPlaceSuggestionsKeydown);
    document.addEventListener('click', (e) => {
        if (!SUGGESTIONS.contains(e.target as Node) && e.target !== TEXT_FILTER) hidePlaceSuggestions();
    });

    OVERLAY.siblingGetter = (id, direction): string | undefined => {
        if (!g_geoData || g_geoData.id === 'sample-data') return undefined;
        const items = Array.from(document.getElementById('thumbnails-grid')!.children)
            .map(img => img instanceof HTMLImageElement ? img.getAttribute('data-id') : null)
            .filter(id => id !== null);
        const index = items.indexOf(id);
        if (index === -1) return undefined;
        else if (direction === 'prev') return index <= 0 ? undefined : items[index - 1];
        else return index >= items.length - 1 ? undefined : items[index + 1];
    }

    TEXT_FILTER.placeholder = 'Filter, e.g. Paris, Person, 2024, .mov';

    // Right-click zooms out. We listen for 'contextmenu' on the <gmp-map> host rather than the map's own 'rightclick'
    // event, because the latter doesn't fire when the right-click lands on a marker, which covers much of the map.
    // preventDefault suppresses the browser's context menu. It counts as user map work: its pointerdown already
    // ended boundsChangedByCode (see the capture listeners above), so the resulting bounds_changed is the user's.
    document.getElementById('map')!.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        MAP.setZoom(Math.max(1, (MAP.getZoom() ?? 1) - 3));
    });
}


function instruct(mode: 'indexing' | 'fresh' | 'stale' | undefined): void {
    let instructions: string;
    const title = '<h1><a href="https://github.com/uniware/geopic/blob/main/README.md">Geopic</a></h1> ';
    const sample = g_geoData && g_geoData.id === 'sample-data' ? '<br/><b>Showing sample data for now.</b>' : '';
    // Privacy is a required disclosure, e.g. of Google Analytics. Usage explains the daily Google Maps cap.
    const links = ' <a class="footer-link" href="privacy.html" target="_blank">Privacy</a>'
        + ' <a class="footer-link" href="usage.html" target="_blank">Usage</a>';
    if (mode === 'indexing') {
        instructions = `${title} Indexing photos <span class="spinner"></span><br/><br/>`
            + `A full index takes about 1 hour for 50,000 photos; incremental updates will finish in about 30 seconds. `
            + `You can reload this page and it will pick up where it left off. `
            + `<pre id="progress">[...preparing bulk indexer...]</pre>`;
    } else if (mode === 'fresh') {
        instructions = `${title} ${g_geoData?.geoItems.length} photos <span id="index">Reindex...</span>${links} <span title="logout" id="logout">\u23CF</span>`;
    } else if (mode === 'stale') {
        instructions = `${title} <span id="index">Index all new photos...</span>${links} <span title="logout" id="logout">\u23CF</span>${sample}`;
    } else if (localStorage.getItem('access_token')) {
        instructions = `${title} <span id="index">Index your photo collection...</span>${links} <span title="logout" id="logout">\u23CF</span>${sample}`;
    } else {
        instructions = `${title} <span id="login">Login to OneDrive to index your photos...</span>${links}${sample}`;
    }

    document.getElementById('instructions')!.innerHTML = instructions;
    document.getElementById('login')?.addEventListener('click', onLoginClick);
    document.getElementById('logout')?.addEventListener('click', onLogoutClick);
    document.getElementById('index')?.addEventListener('click', onIndexClick);
    document.getElementById('clear')?.addEventListener('click', onClearClick);
}

async function onClearClick(): Promise<void> {
    await dbPut(null);
    location.reload();
}

/**
 * Handles the login button click event with OAuth2 PKCE code-flow:
 * - sets up code_challenge and code_verifier
 * - stores the latter in sessionStorage where the response to index.html?code=... will find it (so as to redeem the code)
 * - redirects to the Microsoft login page, with a redirect back to index.html?code=...
 */
export async function onLoginClick(): Promise<void> {
    const base64url = (array: Uint8Array): string => btoa(String.fromCharCode.apply(null, Array.from<number>(array))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
    const code_verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const code_challenge = base64url(new Uint8Array((await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code_verifier)))));
    sessionStorage.setItem('code_verifier', code_verifier);

    const params = new URLSearchParams({
        client_id: CLIENT_ID,
        response_type: 'code',
        redirect_uri: window.location.origin + window.location.pathname,
        scope: GRAPH_SCOPES,
        // Always show Microsoft's account picker: otherwise it silently reuses whichever account last signed in at
        // login.microsoftonline.com, e.g. a work account from the Azure Portal, whose OneDrive Graph calls then fail.
        prompt: 'select_account',
        code_challenge,
        code_challenge_method: 'S256', // means that code_challenge is a SHA256 hash of the code_verifier value, base64url
        state: 'index'
    });
    location.href = `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${params}`;
}

/**
 * Handles the logout button click event.
 */
export async function onLogoutClick(): Promise<void> {
    await dbPut(null);
    localStorage.removeItem('access_token');
    localStorage.removeItem('refresh_token');
    location.href = `https://login.microsoftonline.com/common/oauth2/v2.0/logout?post_logout_redirect_uri=${encodeURIComponent(location.href)}`;
}

/**
 * Called whenever histogram/thumbnails/markers need to be updated, during onBodyLoad() or in response
 * to user actions from installHandlers(). It applies g_filter to g_geoData, figures out what geoItems
 * should be shown on the three surfaces, and shows them!
 */
function showCurrentGeodata(): void {
    TEXT_FILTER.style.display = g_geoData ? 'inline-block' : 'none';
    if (!g_geoData) return;

    const bounds = MAP.getBounds();
    if (!bounds) return;
    const sw = { lat: bounds.getSouthWest().lat(), lng: bounds.getSouthWest().lng() };
    const ne = { lat: bounds.getNorthEast().lat(), lng: bounds.getNorthEast().lng() };
    const [clusters, tally] = asClusters(sw, ne, MAP.getDiv().offsetWidth, g_geoData, g_filter);

    const somePassFilterCount = clusters.reduce((sum, c) => sum + c.somePassFilterItems.length, 0);
    const totalPassFilterCount = clusters.reduce((sum, c) => sum + c.totalPassFilterItems, 0);

    /**
     * The image to display for an item: its thumbnail, or a placeholder if we don't have one. Relies on this
     * invariant of indexImpl: a GeoItem reaches g_geoData only after resolveThumbnails has run on it, so its
     * thumbnailUrl is a data: url unless that fetch failed (see GeoItem.thumbnailFailedAt). The https url left
     * behind in that case is a short-lived link that has already failed, so it would only render as a broken
     * image (and log a 401); clicking the placeholder still opens the full photo, which is fetched separately.
     */
    const thumbnail = (item: GeoItem): string => item.thumbnailUrl.startsWith('data:') ? item.thumbnailUrl : PLACEHOLDER_THUMBNAIL;

    function showItem(item: GeoItem): void {
        if (g_geoData?.id === 'sample-data') OVERLAY.showDataUrl(item.id, item.thumbnailUrl, `<h2>HIGH QUALITY ONLY FOR YOUR OWN ONEDRIVE PHOTOS</h2> ${escapeHtml(item.name)}`);
        else OVERLAY.showId(item.id);
    }

    clusters.sort((a, b) => b.totalPassFilterItems - a.totalPassFilterItems)
    for (const cluster of clusters) {
        const item = cluster.somePassFilterItems.length > 0 ? cluster.somePassFilterItems[0] : cluster.oneFailFilterItem!;
        const allColocated = cluster.somePassFilterItems.every(i => i.position.lat === item.position.lat && i.position.lng === item.position.lng);
        const isUsefulToZoom = (MAP.getZoom() ?? 0) <= 12 || clusters.length > 8
            || totalPassFilterCount - cluster.totalPassFilterItems > 8 || cluster.totalPassFilterItems > 8;
        const clickWillZoom = (MAP.getZoom() ?? 22) < 22 && !allColocated && cluster.totalPassFilterItems > 1 && isUsefulToZoom;
        const visualClass = cluster.totalPassFilterItems === 0 ? ['filtered-out'] : g_filter.text ? ['filter-glow'] : [];
        const pointerClass = clickWillZoom ? ['zoomable'] : [];
        const imgClassName = [...visualClass, ...pointerClass].join(' ');
        const spanText = cluster.totalPassFilterItems <= 1 ? undefined : cluster.totalPassFilterItems.toString();
        const onClick = (): void => clickWillZoom ? MAP.fitBounds(new google.maps.LatLngBounds(cluster.bounds.sw, cluster.bounds.ne)) : showItem(item);
        const marker = MARKER_POOL.add(item.id, thumbnail(item), imgClassName, spanText, onClick);
        marker.position = item.position;
        marker.zIndex = cluster.totalPassFilterItems;
    }
    MARKER_POOL.finishAdding();


    const MAX_THUMBNAILS = 400;
    const fraction = somePassFilterCount > MAX_THUMBNAILS ? MAX_THUMBNAILS / somePassFilterCount : 1;
    const thumbnails = clusters.flatMap(cluster => cluster.somePassFilterItems.slice(0, Math.ceil(cluster.somePassFilterItems.length * fraction))).sort((a, b) => a.date - b.date);
    for (const item of thumbnails) {
        const img = IMG_POOL.add(item.id, thumbnail(item));
        img.title = `${numToDate(item.date).toLocaleDateString(undefined, { timeZone: 'UTC' })} - ${item.name}`; // title is plain text, not HTML, so no escaping
        img.setAttribute('data-id', item.id);
        img.onclick = (): void => showItem(item);
    }
    IMG_POOL.finishAdding();

    HISTOGRAM.setData(tally);
}


/**
 * This function is called when the user clicks the "Index" button.
 * It does a recursive walk of the user's OneDrive Photos folder,
 * and uploads the resulting geo.json file, and updates the link.
 */
export async function onIndexClick(): Promise<void> {
    instruct('indexing');
    const r = await authFetch('https://graph.microsoft.com/v1.0/me/drive/special/photos', indefinitelyRetryOn429);
    if (!r.ok) {
        instruct(undefined);
        const reason = await r.text();
        OVERLAY.showError('Error! Try logging out \u23CF then trying again', reason);
        return;
    }

    // We might be starting a fresh index from scratch, in which case start with a fresh temporary g_geoData
    // while results get built up, and switch over to the finished one once they're ready
    if (!g_geoData || g_geoData.id === 'sample-data') {
        g_geoData = {
            schemaVersion: 0,
            id: 'indexing',
            size: 0,
            lastModifiedDateTime: '',
            cTag: '',
            eTag: '',
            immediateChildCount: 0,
            thumbnailsComplete: true, // vacuously true: this is a placeholder with no items yet, never written to any folder's cache
            folders: [],
            geoItems: [],
        };
    }

    function progress(update: string[] | GeoItem[]): void {
        if (update.length === 0) return;
        if (typeof update[0] === 'string') {
            document.getElementById('progress')!.textContent = [`${g_geoData!.geoItems.length} photos so far`, ...update].join('\n');
        } else if (g_geoData!.id === 'indexing') {
            g_geoData!.geoItems.push(...update as GeoItem[]);
            showCurrentGeodata();
        }
    }

    const photosDriveItem = await r.json();
    try {
        g_geoData = await indexImpl(progress, photosDriveItem);
        await dbPut(g_geoData);
        // Only the order of magnitude ('1000+' means 1000-9999), never the exact library size.
        const n = g_geoData.geoItems.length;
        track('index_complete', { photos: n === 0 ? '0' : `${10 ** Math.floor(Math.log10(n))}+` });
        showCurrentGeodata();
        instruct('fresh');
        // Only after a successful index (cleanupOldCacheFiles assumes every folder now has its new-scheme cache).
        // Not awaited, and its failures are only logged: the index is already saved, so cleanup is best-effort.
        cleanupOldCacheFiles(photosDriveItem).catch(e => console.error(`cleanupOldCacheFiles: ${e}`));
    } catch (e) {
        instruct(undefined);
        let details = String(e);
        let preamble = '';
        if (e instanceof AggregateError) {
            preamble = `${e.message} - `;
            e = e.errors[0];
        }
        if (e instanceof Error) {
            const lines = e.stack?.split('\n') ?? [];
            if (lines.length > 0 && lines[0].includes(e.message)) lines.shift();
            const stack = lines.length > 0 ? ` -  - ` + lines.join(' - ') : '';
            details = `${preamble}${e.message}${stack}`;
        }
        OVERLAY.showError('Error! Try refreshing the page and trying again', details);
        return;
    }
}
