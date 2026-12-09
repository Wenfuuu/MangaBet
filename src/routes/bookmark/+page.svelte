<script lang="ts">
	import { page } from '$app/state';
	import { invalidateAll } from '$app/navigation';
	import { SvelteSet } from 'svelte/reactivity';
	import type { PageData } from './$types';
	import type {
		BookmarkItem,
		MalSyncResult,
		MalListEntry,
		MalImportResult,
		MalReadStatus,
	} from '$lib/types';
	import BookmarkCard from '$lib/components/BookmarkCard.svelte';
	import RateLimitNotice from '$lib/components/RateLimitNotice.svelte';
	import { getMalOverride, getCachedMalId, cacheMalId } from '$lib/api';
	import { showToast } from '$lib/stores/toast.svelte';

	let { data }: { data: PageData } = $props();
	// SvelteSet, not $state(new Set()) — $state only deep-proxies plain objects and
	// arrays, so .add()/.delete() on a plain Set never notifies the template.
	let removingIds = new SvelteSet<number>();

	function onRemoved(b: BookmarkItem) {
		// The client-side cache backing search/filter isn't touched by the form's
		// load rerun, so prune it here or the card returns the moment you search.
		if (allBookmarks) allBookmarks = allBookmarks.filter((x) => x.mangaId !== b.mangaId);
		showToast(`Removed "${b.title}" from bookmarks.`);
	}

	function onRemoveFailed(b: BookmarkItem) {
		removingIds.delete(b.mangaId);
		showToast(`Couldn't remove "${b.title}" — try again.`);
	}

	// fetch all bookmark and filter client-side.
	let query = $state('');
	let searchFocused = $state(false);
	let allBookmarks = $state<BookmarkItem[] | null>(null);
	let loadingAll = $state(false);

	type BookmarkFilter = 'all' | 'no-history' | 'updated' | 'caught-up';
	const filterOptions: { value: BookmarkFilter; label: string }[] = [
		{ value: 'all', label: 'All' },
		{ value: 'no-history', label: 'No history' },
		{ value: 'updated', label: 'New chapters' },
		{ value: 'caught-up', label: 'Caught up' },
	];
	let filter = $state<BookmarkFilter>('all');

	let trimmed = $derived(query.trim().toLowerCase());
	let searching = $derived(trimmed.length > 0);
	// The filter spans the whole library like search, so any non-default filter
	// (or an active search) switches from the paginated view to the client set.
	let filterActive = $derived(searching || filter !== 'all');
	let activeFilterLabel = $derived(filterOptions.find((o) => o.value === filter)?.label ?? 'All');

	function matchesFilter(b: BookmarkItem): boolean {
		switch (filter) {
			case 'no-history':
				return !b.viewedChapter;
			case 'updated':
				return !!(b.viewedChapter && b.currentChapter && b.currentChapter.number > b.viewedChapter.number);
			case 'caught-up':
				return !!(b.viewedChapter && (!b.currentChapter || b.viewedChapter.number >= b.currentChapter.number));
			default:
				return true;
		}
	}

	// lastUpdated is a mix of absolute "YYYY-MM-DD HH:MM" and relative "N unit ago"
	// strings, so normalize both to epoch ms before sorting — lexical comparison
	// can't order "50 minute ago" against "5 hour ago" or against an absolute date.
	const UNIT_MS: Record<string, number> = {
		second: 1_000,
		minute: 60_000,
		hour: 3_600_000,
		day: 86_400_000,
		week: 604_800_000,
		month: 2_592_000_000, // ~30d — coarse but fine for ordering
		year: 31_536_000_000, // ~365d
	};

	function parseUpdatedAt(raw: string): number {
		if (!raw) return -Infinity;
		if (/just now/i.test(raw)) return Date.now();
		const rel = raw.match(/(\d+|an?)\s+(second|minute|hour|day|week|month|year)s?\s+ago/i);
		if (rel) {
			const n = /^\d+$/.test(rel[1]) ? parseInt(rel[1], 10) : 1; // "a"/"an" → 1
			return Date.now() - n * UNIT_MS[rel[2].toLowerCase()];
		}
		const abs = Date.parse(raw.replace(' ', 'T'));
		return Number.isNaN(abs) ? -Infinity : abs; // unknown format sinks
	}

	function byRecentlyUpdated(a: BookmarkItem, b: BookmarkItem): number {
		return parseUpdatedAt(b.lastUpdated) - parseUpdatedAt(a.lastUpdated);
	}

	let results = $derived(
		filterActive && allBookmarks
			? allBookmarks
					.filter((b) => (!trimmed || b.title.toLowerCase().includes(trimmed)) && matchesFilter(b))
					.sort(byRecentlyUpdated)
			: [],
	);

	function setFilter(f: BookmarkFilter) {
		filter = f;
		if (f !== 'all') loadAllBookmarks();
	}

	// /api/bookmarks walks every upstream bookmark page, so search, mass sync and
	// import all share one cached copy and one in-flight request.
	let bookmarksRequest: Promise<BookmarkItem[] | null> | null = null;

	async function fetchAllBookmarks(): Promise<BookmarkItem[] | null> {
		loadingAll = true;
		try {
			const res = await fetch('/api/bookmarks');
			if (res.status === 401) {
				showToast('Session expired — please log in again.');
				return null;
			}
			if (!res.ok) throw new Error(`bookmarks fetch failed: ${res.status}`);
			allBookmarks = await res.json();
			return allBookmarks;
		} finally {
			loadingAll = false;
		}
	}

	// Resolves to null after a 401 (already toasted). Other failures reject.
	function getAllBookmarks(): Promise<BookmarkItem[] | null> {
		if (allBookmarks) return Promise.resolve(allBookmarks);
		bookmarksRequest ??= fetchAllBookmarks().finally(() => (bookmarksRequest = null));
		return bookmarksRequest;
	}

	async function loadAllBookmarks() {
		try {
			await getAllBookmarks();
		} catch (err) {
			console.warn('[bookmark-search] failed to load bookmarks', err);
			showToast('Search unavailable — could not load your bookmarks.');
		}
	}

	let syncing = $state(false);
	let syncDone = $state(0);
	let syncTotal = $state(0);

	async function massSyncToMal() {
		if (syncing) return;
		syncing = true;
		syncDone = 0;
		syncTotal = 0;

		try {
			const [items, listRes] = await Promise.all([getAllBookmarks(), fetch('/api/mal/list')]);
			if (!items) return;
			if (listRes.status === 401) {
				showToast('MAL session expired — reconnect in the account menu.');
				return;
			}
			if (!listRes.ok) throw new Error(`MAL list fetch failed: ${listRes.status}`);
			const listEntries: MalListEntry[] = await listRes.json();
			const malList = new Map(listEntries.map((e) => [e.malId, e]));
			syncTotal = items.length;
			if (items.length === 0) {
				showToast('No bookmarks to sync.');
				return;
			}

			let synced = 0;
			let noMatch = 0;
			let failed = 0;
			let rateLimited = 0;
			let skipped = 0;
			let sessionExpired = false;

			// Diff against the MAL list first: anything already up to date is settled
			// locally with zero requests. Only real changes and unknown mappings go out.
			const queue: { item: BookmarkItem; attempts: number }[] = [];
			for (const item of items) {
				const override = getMalOverride(item.mangaSlug);
				// User marked "not on MAL" — settle without syncing.
				if (override?.malId === null) {
					skipped++;
					syncDone++;
					continue;
				}
				const knownId = override?.malId ?? getCachedMalId(item.mangaSlug);
				const entry = knownId !== null ? malList.get(knownId) : undefined;
				if (entry) {
					const chapter = item.viewedChapter ? Math.floor(item.viewedChapter.number) : 0;
					// Progress already there, or on the list in any status for unread items.
					if (chapter < 1 || entry.chaptersRead >= chapter) {
						synced++;
						syncDone++;
						continue;
					}
				}
				queue.push({ item, attempts: 0 });
			}

			const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
			const MAX_ATTEMPTS = 4;
			// When any request gets a 429, all workers pause until this timestamp.
			let pauseUntil = 0;
			const worker = async () => {
				while (queue.length > 0 && !sessionExpired) {
					const wait = pauseUntil - Date.now();
					if (wait > 0) {
						await sleep(wait);
						continue;
					}
					const entry = queue.shift();
					if (!entry) break;
					const { item } = entry;
					try {
						const override = getMalOverride(item.mangaSlug);
						const cachedId = override ? null : getCachedMalId(item.mangaSlug);
						const chapter = item.viewedChapter ? Math.floor(item.viewedChapter.number) : 0;
						const r = await fetch('/api/mal/sync', {
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({
								slug: item.mangaSlug,
								title: item.title,
								...(override ? { malId: override.malId, trusted: true } : {}),
								...(cachedId ? { malId: cachedId } : {}),
								...(chapter >= 1 ? { chapter } : { planToRead: true }),
							}),
						});
						if (r.status === 401) {
							sessionExpired = true;
							return;
						}
						if (r.status === 429) {
							entry.attempts++;
							if (entry.attempts >= MAX_ATTEMPTS) {
								rateLimited++;
								syncDone++;
								continue;
							}
							// Exponential backoff shared by all workers, then retry the item.
							pauseUntil = Date.now() + Math.min(15000, 2000 * 2 ** entry.attempts);
							queue.push(entry);
							continue;
						}
						if (!r.ok) throw new Error(`sync failed: ${r.status}`);
						const result: MalSyncResult = await r.json();
						if (result.synced) {
							synced++;
							if (result.malId) cacheMalId(item.mangaSlug, result.malId);
						} else {
							noMatch++; // unmapped or suspect oneshot mapping
						}
						syncDone++;
					} catch (err) {
						console.warn(`[mal-mass-sync] "${item.mangaSlug}" failed`, err);
						failed++;
						syncDone++;
					}
					await sleep(150);
				}
			};
			await Promise.all(Array.from({ length: 2 }, worker));

			if (sessionExpired) {
				showToast('MAL session expired — reconnect in the account menu.');
				return;
			}
			const parts = [`${synced} synced`];
			if (noMatch > 0) parts.push(`${noMatch} no MAL match`);
			if (skipped > 0) parts.push(`${skipped} skipped (not on MAL)`);
			if (rateLimited > 0) parts.push(`${rateLimited} rate-limited (run again in a minute)`);
			if (failed > 0) parts.push(`${failed} failed`);
			showToast(`MAL sync: ${parts.join(' · ')}`);
		} catch (err) {
			console.warn('[mal-mass-sync] failed', err);
			showToast('MAL sync failed — could not load bookmarks or MAL list.');
		} finally {
			syncing = false;
		}
	}

	// Every MAL status comes across: bookmarks are a flat list with no status of
	// their own, so there is nothing for on-hold or dropped to conflict with.
	// Listed explicitly rather than accepting anything, so an entry MAL returns
	// without a list status is skipped instead of silently imported.
	const IMPORT_STATUSES: ReadonlySet<string> = new Set<MalReadStatus>([
		'reading',
		'completed',
		'on_hold',
		'dropped',
		'plan_to_read',
	]);

	let importing = $state(false);
	let importDone = $state(0);
	let importTotal = $state(0);

	async function massImportFromMal() {
		if (importing) return;
		importing = true;
		importDone = 0;
		importTotal = 0;

		try {
			const [listRes, bookmarks] = await Promise.all([fetch('/api/mal/list'), getAllBookmarks()]);
			if (!bookmarks) return;
			if (listRes.status === 401) {
				showToast('MAL session expired — reconnect in the account menu.');
				return;
			}
			if (!listRes.ok) throw new Error(`MAL list fetch failed: ${listRes.status}`);

			const listEntries: MalListEntry[] = await listRes.json();
			const bookmarkedSlugs = new Set(bookmarks.map((b) => b.mangaSlug));

			// Invert the slug→malId knowledge the export sync already built: every MAL
			// entry that maps to a bookmark we hold is settled for zero requests.
			const bookmarkedMalIds = new Set<number>();
			for (const slug of bookmarkedSlugs) {
				const known = getMalOverride(slug)?.malId ?? getCachedMalId(slug);
				if (known) bookmarkedMalIds.add(known);
			}

			const importable = listEntries.filter((e) => IMPORT_STATUSES.has(e.status) && e.title);
			const incomplete = listEntries.length - importable.length;
			const queue = importable
				.filter((e) => !bookmarkedMalIds.has(e.malId))
				.map((entry) => ({ entry, attempts: 0 }));
			let alreadyHad = importable.length - queue.length;
			// Count against every importable entry, not just the queued ones. Entries
			// settled by the local diff are already done, so seeding the counter with
			// them keeps the total matching the MAL list instead of silently shrinking it.
			importTotal = importable.length;
			importDone = alreadyHad;
			if (queue.length === 0) {
				showToast(`Nothing new to import — all ${alreadyHad} already bookmarked.`);
				return;
			}

			let added = 0;
			let unmatched = 0;
			let failed = 0;
			let rateLimited = 0;
			let loggedOut = false;

			const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
			const MAX_ATTEMPTS = 5;
			// When any request gets a 429/503, the worker pauses until this timestamp.
			let pauseUntil = 0;
			const worker = async () => {
				while (queue.length > 0 && !loggedOut) {
					const wait = pauseUntil - Date.now();
					if (wait > 0) {
						await sleep(wait);
						continue;
					}
					const job = queue.shift();
					if (!job) break;
					try {
						const r = await fetch('/api/mal/import', {
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({ malId: job.entry.malId, title: job.entry.title }),
						});
						if (r.status === 401) {
							loggedOut = true;
							return;
						}
						if (r.status === 429 || r.status === 503) {
							job.attempts++;
							if (job.attempts >= MAX_ATTEMPTS) {
								rateLimited++;
								importDone++;
								continue;
							}
							pauseUntil = Date.now() + Math.min(30000, 2000 * 2 ** job.attempts);
							queue.push(job);
							continue;
						}
						if (!r.ok) throw new Error(`import failed: ${r.status}`);
						const result: MalImportResult = await r.json();
						if (!result.imported) {
							unmatched++;
						} else if (result.slug && bookmarkedSlugs.has(result.slug)) {
							// Resolved to something already bookmarked under a slug we had no
							// MAL id for — the add was a no-op upstream.
							alreadyHad++;
						} else {
							added++;
							if (result.slug) {
								bookmarkedSlugs.add(result.slug);
								// Feed the forward cache so a later export sync skips its lookup.
								cacheMalId(result.slug, job.entry.malId);
							}
						}
						importDone++;
					} catch (err) {
						console.warn(`[mal-import] #${job.entry.malId} "${job.entry.title}" failed`, err);
						failed++;
						importDone++;
					}
					// Paced for MAL-Sync's reverse lookup, the binding limit here. Measured:
					// ~2.5s spacing draws no 429s while sub-second spacing draws them on
					// nearly every call, and each one costs more in backoff than pacing does.
					await sleep(1500);
				}
			};
			// Single worker on purpose: MAL-Sync's reverse lookup rate limits hard, and
			// a 429 storm costs far more time in backoff than parallelism saves.
			await worker();

			if (loggedOut) {
				showToast('Session expired — please log in again.');
				return;
			}
			const parts = [`${added} added`];
			if (alreadyHad > 0) parts.push(`${alreadyHad} already bookmarked`);
			if (incomplete > 0) parts.push(`${incomplete} skipped (no MAL status)`);
			if (unmatched > 0) parts.push(`${unmatched} not found on site`);
			if (rateLimited > 0) parts.push(`${rateLimited} rate-limited (run again in a minute)`);
			if (failed > 0) parts.push(`${failed} failed`);
			showToast(`MAL import: ${parts.join(' · ')}`);

			if (added > 0) {
				allBookmarks = null;
				await invalidateAll();
				// Search and filters read the client copy, so refill it now or they show nothing.
				if (filterActive) await loadAllBookmarks();
			}
		} catch (err) {
			console.warn('[mal-import] failed', err);
			showToast('MAL import failed — could not load your MAL list or bookmarks.');
		} finally {
			importing = false;
		}
	}
</script>

<svelte:head><title>Bookmarks · MangaBet</title></svelte:head>

<div class="max-w-[1400px] mx-auto px-4 sm:px-8 pt-9 pb-24">
	<div class="mb-9">
		<div class="font-mono text-[11px] text-fg-faint tracking-[0.18em] uppercase mb-2.5">
			My library
		</div>
		<h1 class="font-serif text-3xl sm:text-[44px] font-semibold text-fg m-0 tracking-[-0.02em]">
			Bookmarks
		</h1>
		{#if !data.rateLimited}
			<div class="font-sans text-sm text-fg-faint mt-2">
				{#if filterActive}
					{results.length} {results.length === 1 ? 'result' : 'results'}{searching ? ` for "${query.trim()}"` : ''}
				{:else}
					{data.bookmarks.totalStories} {data.bookmarks.totalStories === 1 ? 'title' : 'titles'} saved
				{/if}
			</div>

			{#if data.bookmarks.totalStories > 0}
				<div class="mt-4 max-w-[380px]">
					<div class="flex items-center gap-2.5 px-3.5 py-2.5 border rounded-lg transition-all duration-150 {searchFocused ? 'bg-surface-2 border-edge/45' : 'bg-surface border-edge/15'}">
						<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" stroke-width="2" class="shrink-0">
							<circle cx="11" cy="11" r="7" />
							<path d="m20 20-3.5-3.5" />
						</svg>
						<input
							bind:value={query}
							onfocus={() => { searchFocused = true; loadAllBookmarks(); }}
							onblur={() => (searchFocused = false)}
							placeholder="Search your bookmarks…"
							class="flex-1 min-w-0 bg-transparent border-none outline-none font-sans text-sm text-fg placeholder:text-fg-faint"
						/>
						{#if searching}
							<button
								type="button"
								aria-label="Clear search"
								onclick={() => (query = '')}
								class="shrink-0 grid place-items-center bg-transparent border-none cursor-pointer text-fg-faint hover:text-fg transition-colors duration-150"
							>
								<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
									<line x1="18" y1="6" x2="6" y2="18" />
									<line x1="6" y1="6" x2="18" y2="18" />
								</svg>
							</button>
						{/if}
					</div>

					<div class="mt-3 flex flex-wrap gap-2">
						{#each filterOptions as opt}
							<button
								type="button"
								onclick={() => setFilter(opt.value)}
								class="px-3 py-1.5 rounded-full font-sans text-xs cursor-pointer border transition-colors duration-150 {filter === opt.value
									? 'bg-accent/15 text-accent border-accent/40'
									: 'bg-fg/5 text-fg-soft border-edge/15 hover:text-fg hover:border-edge/25'}"
							>
								{opt.label}
							</button>
						{/each}
					</div>
				</div>
			{/if}
			{#if page.data.malConnected}
				<div class="flex flex-wrap items-center justify-center gap-2 mt-4">
					{#if data.bookmarks.totalStories > 0}
						<button
							class="inline-flex items-center gap-2 px-4 py-2.5 bg-surface border border-edge/15 rounded-lg font-sans text-sm text-fg-soft cursor-pointer hover:text-fg hover:border-edge/25 transition-colors duration-150 disabled:opacity-60 disabled:cursor-wait"
							disabled={syncing || importing}
							onclick={massSyncToMal}
						>
							<svg
								width="14"
								height="14"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								stroke-width="2"
								class={syncing ? 'animate-spin' : ''}
							>
								<path d="M21 12a9 9 0 1 1-2.64-6.36" />
								<polyline points="21 3 21 9 15 9" />
							</svg>
							{syncing
								? `Syncing${syncTotal > 0 ? ` ${syncDone}/${syncTotal}` : ''}…`
								: 'Sync all to MAL'}
						</button>
					{/if}
					<button
						class="inline-flex items-center gap-2 px-4 py-2.5 bg-surface border border-edge/15 rounded-lg font-sans text-sm text-fg-soft cursor-pointer hover:text-fg hover:border-edge/25 transition-colors duration-150 disabled:opacity-60 disabled:cursor-wait"
						disabled={syncing || importing}
						onclick={massImportFromMal}
					>
						<svg
							width="14"
							height="14"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							class={importing ? 'animate-pulse' : ''}
						>
							<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
							<polyline points="7 10 12 15 17 10" />
							<line x1="12" y1="15" x2="12" y2="3" />
						</svg>
						{importing
							? `Importing${importTotal > 0 ? ` ${importDone}/${importTotal}` : ''}…`
							: 'Import from MAL'}
					</button>
				</div>
			{/if}
		{/if}
	</div>

	{#if data.rateLimited}
		<RateLimitNotice />
	{:else if filterActive}
		{#if loadingAll && !allBookmarks}
			<div class="py-20 text-center font-serif text-2xl text-fg-faint">Loading…</div>
		{:else if results.length === 0}
			<div class="py-20 text-center font-serif text-2xl text-fg-faint">
				{#if searching}
					No bookmarks match "{query.trim()}"{filter !== 'all' ? ` under "${activeFilterLabel}"` : ''}.
				{:else}
					Nothing under "{activeFilterLabel}".
				{/if}
			</div>
		{:else}
			<div class="flex flex-col gap-3 max-w-[760px] mx-auto">
				{#each results as b (b.mangaId)}
					{#if !removingIds.has(b.mangaId)}
						<BookmarkCard
							bookmark={b}
							href="/manga/{b.mangaSlug}/{b.mangaId}"
							onRemoveStart={() => removingIds.add(b.mangaId)}
							onRemoveSuccess={() => onRemoved(b)}
							onRemoveError={() => onRemoveFailed(b)}
						/>
					{/if}
				{/each}
			</div>
		{/if}
	{:else if data.bookmarks.items.length === 0}
		<div class="py-20 text-center font-serif text-2xl text-fg-faint">
			{data.bookmarks.page > 1 ? 'No bookmarks on this page.' : 'No bookmarks yet.'}
		</div>
	{:else}
		{#key data.bookmarks.page}
			<div class="flex flex-col gap-3 max-w-[760px] mx-auto">
				{#each data.bookmarks.items as b (b.mangaId)}
					{#if !removingIds.has(b.mangaId)}
						<BookmarkCard
							bookmark={b}
							href="/manga/{b.mangaSlug}/{b.mangaId}"
							onRemoveStart={() => removingIds.add(b.mangaId)}
							onRemoveSuccess={() => onRemoved(b)}
							onRemoveError={() => onRemoveFailed(b)}
						/>
					{/if}
				{/each}
			</div>
		{/key}
	{/if}

	{#if !data.rateLimited && !filterActive && data.bookmarks.totalPages > 1}
		<div class="mt-12 flex items-center justify-center gap-3">
			{#if data.bookmarks.page > 1}
				<a
					href="/bookmark?page={data.bookmarks.page - 1}"
					class="inline-flex items-center gap-2 px-4 py-2.5 bg-surface border border-edge/15 rounded-lg font-sans text-sm text-fg-soft hover:text-fg hover:border-edge/25 transition-colors duration-150"
				>
					<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
						<polyline points="15 18 9 12 15 6" />
					</svg>
					Previous
				</a>
			{/if}

			<span class="font-mono text-[11px] text-fg-faint tracking-[0.12em] px-2">
				PAGE {data.bookmarks.page} / {data.bookmarks.totalPages}
			</span>

			{#if data.bookmarks.page < data.bookmarks.totalPages}
				<a
					href="/bookmark?page={data.bookmarks.page + 1}"
					class="inline-flex items-center gap-2 px-4 py-2.5 bg-surface border border-edge/15 rounded-lg font-sans text-sm text-fg-soft hover:text-fg hover:border-edge/25 transition-colors duration-150"
				>
					Next
					<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
						<polyline points="9 18 15 12 9 6" />
					</svg>
				</a>
			{/if}
		</div>
	{/if}
</div>
