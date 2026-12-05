import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";

import type {
  AuthSession,
  CatalogBrowseResult,
  CatalogFilterGroup,
  CatalogSortOption,
  GameInfo,
  GamePanelResult,
  StreamRegion,
  SubscriptionInfo,
} from "@shared/gfn";

import { loadCatalogPreferences, saveCatalogPreferences, VARIANT_SELECTION_LOCALSTORAGE_KEY } from "../lib/catalogPreferences";
import {
  clearCatalogSnapshot,
  loadCatalogSnapshot,
  saveCatalogSnapshot,
} from "../lib/catalogSnapshot";
import {
  areStringArraysEqual,
  defaultVariantId,
  getSelectedVariant,
  mergeVariantSelections,
} from "../lib/gameCatalog";
import {
  flattenStorePanelGames,
  getLibrarySelectedVariantId,
  markGameOwnedInList,
  markGameOwnedInPanels,
  upsertMarkedOwnedLibraryGame,
} from "../lib/gameOwnershipMutators";
import {
  canPaintFeaturedResponse,
  canPersistFeatured,
  featuredOwnerKeyFor,
  resolveFeaturedOwnership,
} from "../lib/featuredOwnership";
import {
  buildProxyAwareCatalogQueryKey,
  getSessionProxyUiScope,
  hasSessionProxyCredentials,
} from "../lib/sessionProxy";

type TranslateFunction = typeof import("../i18n").t;

export type CatalogClearMode = "logout" | "no-session";

export interface ClearSessionCatalogOptions {
  clearFeatured?: boolean;
}

export interface UseCatalogDataInput {
  authSession: AuthSession | null;
  activeSessionProxyUrl: string | undefined;
  effectiveStreamingBaseUrl: string;
  currentPage: "home" | "library" | "captures" | "friends" | "wifi" | "settings";
  effectiveControllerMode: boolean;
  isInitializing: boolean;
  t: TranslateFunction;
}

export interface CatalogData {
  games: GameInfo[];
  featuredGames: GameInfo[];
  isLoadingFeaturedGames: boolean;
  storePanels: GamePanelResult[];
  libraryGames: GameInfo[];
  searchQuery: string;
  setSearchQuery: Dispatch<SetStateAction<string>>;
  selectedGameId: string;
  setSelectedGameId: Dispatch<SetStateAction<string>>;
  variantByGameId: Record<string, string>;
  setVariantByGameId: Dispatch<SetStateAction<Record<string, string>>>;
  isLoadingCatalog: boolean;
  isLoadingLibrary: boolean;
  isLoadingStorePanels: boolean;
  catalogFilterGroups: CatalogFilterGroup[];
  catalogSortOptions: CatalogSortOption[];
  catalogSelectedSortId: string;
  setCatalogSelectedSortId: Dispatch<SetStateAction<string>>;
  catalogSelectedFilterIds: string[];
  setCatalogSelectedFilterIds: Dispatch<SetStateAction<string[]>>;
  catalogTotalCount: number;
  catalogSupportedCount: number;
  catalogFilterKey: string;
  markOwnedInFlightByVariantId: Record<string, boolean>;
  catalogActionNotice: { tone: "success" | "warn"; text: string } | null;
  setCatalogActionNotice: Dispatch<SetStateAction<{ tone: "success" | "warn"; text: string } | null>>;
  regions: StreamRegion[];
  setRegions: Dispatch<SetStateAction<StreamRegion[]>>;
  subscriptionInfo: SubscriptionInfo | null;
  setSubscriptionInfo: Dispatch<SetStateAction<SubscriptionInfo | null>>;
  storePanelGames: GameInfo[];
  allKnownGames: GameInfo[];
  resetStorePanels: () => void;
  applyVariantSelections: (catalog: GameInfo[]) => void;
  hydrateCatalogSnapshot: (session: AuthSession, proxyUrl?: string) => string | null;
  loadSessionRuntimeData: (
    session: AuthSession,
    options?: {
      background?: boolean;
      proxyUrl?: string;
    },
  ) => Promise<void>;
  clearSessionCatalog: (mode: CatalogClearMode, options?: ClearSessionCatalogOptions) => void;
  loadGames: (targetSource: "main" | "library", options?: { background?: boolean }) => Promise<void>;
  /** True when the last catalogue request failed and nothing is on screen. */
  catalogError: boolean;
  loadStorePanels: (options?: { force?: boolean; background?: boolean }) => Promise<void>;
  handleMarkGameOwned: (game: GameInfo, selectedVariantId?: string) => Promise<void>;
  handleSelectGameVariant: (gameId: string, variantId: string) => void;
  handleToggleCatalogFilter: (filterId: string) => void;
  loadSubscriptionInfo: (session: AuthSession) => Promise<void>;
}

export function useCatalogData({
  authSession,
  activeSessionProxyUrl,
  effectiveStreamingBaseUrl,
  currentPage,
  effectiveControllerMode,
  isInitializing,
  t,
}: UseCatalogDataInput): CatalogData {
  const [games, setGames] = useState<GameInfo[]>([]);
  const [featuredGames, setFeaturedGames] = useState<GameInfo[]>([]);
  /** Latest featured list, readable from callbacks that must not re-subscribe. */
  const latestFeaturedGamesRef = useRef<GameInfo[]>([]);
  /**
   * Account the hero currently on screen belongs to.
   *
   * A failed refresh is allowed to keep the shown list (it beats a hole), but
   * only for the account it came from. Without this, a failed request right
   * after switching A → B left A's carousel on screen under B's name.
   */
  const featuredOwnerRef = useRef<string | null>(null);
  /**
   * The account the app is showing *right now*.
   *
   * Separate from `featuredOwnerRef`, which only records who the hero on screen
   * came from (and is null while no list is shown). A background hero request
   * has to compare against the current identity, not against "whose hero is
   * visible" — otherwise an account switch that cleared the hero leaves nothing
   * to compare with and A's late response is accepted for B.
   */
  const activeOwnerKeyRef = useRef<string | null>(null);
  /** Identity of the account a hero belongs to. */
  const featuredOwnerKey = (session: Pick<AuthSession, "user" | "provider">): string =>
    featuredOwnerKeyFor(session.user.userId, session.provider.streamingServiceUrl);

  const applyFeaturedGames = useCallback((next: GameInfo[]): void => {
    latestFeaturedGamesRef.current = next;
    setFeaturedGames(next);
  }, []);

  /**
   * True while the featured/hero request is still in flight.
   *
   * The home hero is built from `featuredGames` plus the resume slot, and that
   * request finishes independently of the catalog. Without this flag the page
   * rendered "no hero" first and then inserted one above the content when the
   * request landed, pushing every row down (the reported "バーが出てくるのに
   * 時間がかかる" / content jump).
   */
  const [isLoadingFeaturedGames, setIsLoadingFeaturedGames] = useState(false);
  const [storePanels, setStorePanels] = useState<GamePanelResult[]>([]);
  const [libraryGames, setLibraryGames] = useState<GameInfo[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedGameId, setSelectedGameId] = useState("");
  const [variantByGameId, setVariantByGameId] = useState<Record<string, string>>({});
  const [isLoadingCatalog, setIsLoadingCatalog] = useState(false);
  const [catalogError, setCatalogError] = useState(false);
  const [isLoadingLibrary, setIsLoadingLibrary] = useState(false);
  const [isLoadingStorePanels, setIsLoadingStorePanels] = useState(false);
  const [catalogFilterGroups, setCatalogFilterGroups] = useState<CatalogFilterGroup[]>([]);
  const [catalogSortOptions, setCatalogSortOptions] = useState<CatalogSortOption[]>([]);
  const [catalogSelectedSortId, setCatalogSelectedSortId] = useState(() => loadCatalogPreferences().sortId);
  const [catalogSelectedFilterIds, setCatalogSelectedFilterIds] = useState<string[]>(() => loadCatalogPreferences().filterIds);
  const [catalogTotalCount, setCatalogTotalCount] = useState(0);
  const [catalogSupportedCount, setCatalogSupportedCount] = useState(0);
  const catalogFilterKey = useMemo(() => catalogSelectedFilterIds.join("|"), [catalogSelectedFilterIds]);
  const [markOwnedInFlightByVariantId, setMarkOwnedInFlightByVariantId] = useState<Record<string, boolean>>({});
  const [catalogActionNotice, setCatalogActionNotice] = useState<{
    tone: "success" | "warn";
    text: string;
  } | null>(null);
  const [regions, setRegions] = useState<StreamRegion[]>([]);
  const [subscriptionInfo, setSubscriptionInfo] = useState<SubscriptionInfo | null>(null);

  const storePanelsLoadedContextRef = useRef("");
  const storePanelsLoadIdRef = useRef(0);
  // Generation guards: only the newest request per source may apply its
  // results; a stale in-flight response (previous search/filter/sort/region)
  // must never clobber fresher data.
  const catalogLoadIdRef = useRef(0);
  const libraryLoadIdRef = useRef(0);
  const runtimeDataLoadIdRef = useRef(0);
  const lastCatalogQueryRef = useRef<string | null>(null);
  const lastCatalogProxyUrlRef = useRef<string | undefined>(undefined);

  const resetStorePanels = useCallback((): void => {
    storePanelsLoadIdRef.current += 1;
    storePanelsLoadedContextRef.current = "";
    setStorePanels([]);
    setIsLoadingStorePanels(false);
  }, []);

  const applyVariantSelections = useCallback((catalog: GameInfo[]): void => {
    setVariantByGameId((prev) => mergeVariantSelections(prev, catalog));
  }, []);

  const applyCatalogBrowseResult = useCallback((catalogResult: CatalogBrowseResult): void => {
    setCatalogError(false);
    setGames(catalogResult.games);
    setCatalogFilterGroups(catalogResult.filterGroups);
    setCatalogSortOptions(catalogResult.sortOptions);
    setCatalogSelectedSortId((previous) => previous === catalogResult.selectedSortId ? previous : catalogResult.selectedSortId);
    setCatalogSelectedFilterIds((previous) => areStringArraysEqual(previous, catalogResult.selectedFilterIds) ? previous : catalogResult.selectedFilterIds);
    setCatalogTotalCount(catalogResult.totalCount);
    setCatalogSupportedCount(catalogResult.numberSupported);
    setSelectedGameId((previous) => catalogResult.games.some((game) => game.id === previous) ? previous : (catalogResult.games[0]?.id ?? ""));
    applyVariantSelections(catalogResult.games);
  }, [applyVariantSelections]);

  const persistCatalogSnapshot = useCallback((
    session: AuthSession,
    catalogResult: CatalogBrowseResult,
    library: GameInfo[],
    queryKey: string,
    proxyUrl?: string,
  ): void => {
    if (hasSessionProxyCredentials(proxyUrl)) {
      clearCatalogSnapshot();
      return;
    }

    saveCatalogSnapshot({
      version: 1,
      userId: session.user.userId,
      streamingBaseUrl: session.provider.streamingServiceUrl,
      queryKey,
      games: catalogResult.games,
      // The hero is part of "what this page looked like last time", so a return
      // visit paints it from disk instead of waiting for the network.
      featuredGames: latestFeaturedGamesRef.current,
      libraryGames: library,
      filterGroups: catalogResult.filterGroups,
      sortOptions: catalogResult.sortOptions,
      totalCount: catalogResult.totalCount,
      supportedCount: catalogResult.numberSupported,
      savedAt: Date.now(),
    });
  }, []);

  /**
   * Restores the previous visit's catalogue as the first paint.
   *
   * Returns the query key it hydrated (or null) **and** whether the hero came
   * with it. The caller needs the second bit: with a remembered hero the page
   * has something to show at once, without one it must still ask for the hero
   * before waiting on the catalogue.
   */
  const hydrateCatalogSnapshot = useCallback((session: AuthSession, proxyUrl: string | undefined = activeSessionProxyUrl): string | null => {
    if (hasSessionProxyCredentials(proxyUrl)) {
      clearCatalogSnapshot();
      return null;
    }

    const queryKey = buildProxyAwareCatalogQueryKey("", catalogSelectedFilterIds, catalogSelectedSortId, proxyUrl);
    const snapshot = loadCatalogSnapshot(
      session.user.userId,
      session.provider.streamingServiceUrl,
      queryKey,
    );
    if (!snapshot) {
      return null;
    }
    setCatalogError(false);

    setGames(snapshot.games);
    setLibraryGames(snapshot.libraryGames);
    const rememberedFeatured = Array.isArray(snapshot.featuredGames) ? snapshot.featuredGames : [];
    featuredOwnerRef.current = featuredOwnerKey(session);
    activeOwnerKeyRef.current = featuredOwnerRef.current;
    if (rememberedFeatured.length > 0) {
      // Shown immediately so the hero is not a skeleton on a return visit; the
      // background load below replaces it with the current list.
      applyFeaturedGames(rememberedFeatured);
    }
    setCatalogFilterGroups(snapshot.filterGroups);
    setCatalogSortOptions(snapshot.sortOptions);
    setCatalogTotalCount(snapshot.totalCount);
    setCatalogSupportedCount(snapshot.supportedCount);
    setSelectedGameId((previous) => (
      snapshot.games.some((game) => game.id === previous) ? previous : (snapshot.games[0]?.id ?? "")
    ));
    applyVariantSelections([...snapshot.games, ...snapshot.libraryGames]);
    lastCatalogQueryRef.current = queryKey;
    lastCatalogProxyUrlRef.current = proxyUrl;
    return queryKey;
  }, [activeSessionProxyUrl, applyVariantSelections, catalogSelectedFilterIds, catalogSelectedSortId]);

  const loadSessionRuntimeData = useCallback(async (
    session: AuthSession,
    options?: { background?: boolean; proxyUrl?: string },
  ): Promise<void> => {
    const token = session.tokens.idToken ?? session.tokens.accessToken;
    const streamingBaseUrl = session.provider.streamingServiceUrl;
    const userId = session.user.userId;
    const loadId = ++runtimeDataLoadIdRef.current;
    const isCurrentLoad = (): boolean => runtimeDataLoadIdRef.current === loadId;
    const background = options?.background === true;
    const proxyUrl = options?.proxyUrl ?? activeSessionProxyUrl;
    const ownerKey = featuredOwnerKey(session);
    // Recorded before any await, so a hero request that is already in flight
    // for the previous account can see that it is stale when it lands.
    activeOwnerKeyRef.current = ownerKey;

    const shownOwnership = {
      ownerKey: featuredOwnerRef.current,
      hasList: latestFeaturedGamesRef.current.length > 0,
    };
    if (resolveFeaturedOwnership(shownOwnership, ownerKey) === "clear") {
      // A different account (or provider) than the one on screen: drop the old
      // hero now rather than leaving another account's carousel up until the
      // refresh lands — and definitely not after it fails.
      featuredOwnerRef.current = ownerKey;
      applyFeaturedGames([]);
    }
    const catalogQueryKey = buildProxyAwareCatalogQueryKey("", catalogSelectedFilterIds, catalogSelectedSortId, proxyUrl);

    if (!background) {
      lastCatalogQueryRef.current = null;
      lastCatalogProxyUrlRef.current = proxyUrl;
      setIsLoadingCatalog(true);
      setIsLoadingLibrary(true);
    }

    void window.openNow.getRegions({ token }).then((discovered) => {
      if (isCurrentLoad()) setRegions(discovered);
    }).catch((error) => {
      console.warn("Failed to load regions:", error);
      if (isCurrentLoad()) setRegions([]);
    });

    void window.openNow.fetchSubscription({
      token,
      providerStreamingBaseUrl: streamingBaseUrl,
      userId: session.user.userId,
    }).then((subscription) => {
      if (isCurrentLoad()) setSubscriptionInfo(subscription);
    }).catch((error) => {
      console.warn("Failed to load subscription info:", error);
      if (isCurrentLoad()) setSubscriptionInfo(null);
    });

    let latestCatalogResult: CatalogBrowseResult | null = null;
    let latestLibraryGames: GameInfo[] | null = null;

    void window.openNow.browseCatalog({
      token,
      userId,
      providerStreamingBaseUrl: streamingBaseUrl,
      proxyUrl,
      searchQuery: "",
      sortId: catalogSelectedSortId,
      filterIds: catalogSelectedFilterIds,
    }).then((catalogResult) => {
      if (!isCurrentLoad()) return;
      latestCatalogResult = catalogResult;
      applyCatalogBrowseResult(catalogResult);
      lastCatalogQueryRef.current = catalogQueryKey;
      lastCatalogProxyUrlRef.current = proxyUrl;
      if (latestLibraryGames) {
        persistCatalogSnapshot(session, catalogResult, latestLibraryGames, catalogQueryKey, proxyUrl);
      }
    }).catch((error) => {
      console.error("Catalog load failed:", error);
      if (!isCurrentLoad() || background) return;
      setGames([]);
      setCatalogFilterGroups([]);
      setCatalogSortOptions([]);
      setCatalogTotalCount(0);
      setCatalogSupportedCount(0);
      // Without this the grid simply stayed empty and `isLoadingCatalog`
      // dropped to false, i.e. the visitor saw the permanent "ゲームが見つかり
      // ません" shelf while the request had actually failed.
      setCatalogError(true);
    }).finally(() => {
      if (isCurrentLoad() && !background) setIsLoadingCatalog(false);
    });

    void window.openNow.fetchLibraryGames({
      token,
      userId,
      providerStreamingBaseUrl: streamingBaseUrl,
      proxyUrl,
    }).then((libGames) => {
      if (!isCurrentLoad()) return;
      latestLibraryGames = libGames;
      setLibraryGames(libGames);
      applyVariantSelections(libGames);
      if (latestCatalogResult) {
        persistCatalogSnapshot(session, latestCatalogResult, libGames, catalogQueryKey, proxyUrl);
      }
    }).catch((error) => {
      console.error("Library load failed:", error);
      if (!isCurrentLoad() || background) return;
      setLibraryGames([]);
    }).finally(() => {
      if (isCurrentLoad() && !background) setIsLoadingLibrary(false);
    });

    // The hero is requested first and on its own route (`/api/catalog/featured`),
    // which is one cheap panel fetch. It used to be a slice of the catalogue
    // response, so the banner could not appear until the whole catalogue had
    // been paged and enriched — the reported "バーが出るまで時間がかかる".
    setIsLoadingFeaturedGames(true);
    void window.openNow.fetchFeaturedGames({
      token,
      userId,
      providerStreamingBaseUrl: streamingBaseUrl,
      proxyUrl,
    }).then((featured) => {
      if (!isCurrentLoad()) return;
      featuredOwnerRef.current = ownerKey;
      applyFeaturedGames(featured);
      // The catalogue and library handlers above already wrote a snapshot, and
      // they can finish before this request does — in which case the snapshot
      // captured an empty or stale hero, and the next visit would show a
      // skeleton for no reason. Rewrite it now that the real list is known.
      if (
        latestCatalogResult &&
        latestLibraryGames &&
        // Last line of defence: never let one account's hero into another's
        // snapshot, which the next visit would trust.
        canPersistFeatured(featuredOwnerRef.current, ownerKey)
      ) {
        persistCatalogSnapshot(session, latestCatalogResult, latestLibraryGames, catalogQueryKey, proxyUrl);
      }
    }).catch((error) => {
      console.warn("Featured games load failed:", error);
      // Keep what is on screen only if it belongs to *this* account — the
      // remembered list from a return visit, or a list this same session had
      // already loaded. Another account's hero was cleared above and stays so.
      if (!isCurrentLoad()) return;
      const shown = { ownerKey: featuredOwnerRef.current, hasList: latestFeaturedGamesRef.current.length > 0 };
      if (resolveFeaturedOwnership(shown, ownerKey) === "clear") {
        featuredOwnerRef.current = ownerKey;
        applyFeaturedGames([]);
      }
    }).finally(() => {
      // Always clear: a background reload must not leave the skeleton up.
      if (isCurrentLoad()) setIsLoadingFeaturedGames(false);
    });
  }, [
    activeSessionProxyUrl,
    applyCatalogBrowseResult,
    applyVariantSelections,
    catalogSelectedFilterIds,
    catalogSelectedSortId,
    persistCatalogSnapshot,
  ]);

  const clearSessionCatalog = useCallback((mode: CatalogClearMode, options?: ClearSessionCatalogOptions): void => {
    runtimeDataLoadIdRef.current += 1;
    resetStorePanels();
    setGames([]);
    setLibraryGames([]);
    setSubscriptionInfo(null);
    setCatalogFilterGroups([]);
    setCatalogSortOptions([]);
    setCatalogTotalCount(0);
    setCatalogSupportedCount(0);
    setIsLoadingCatalog(false);
    setIsLoadingLibrary(false);
    setCatalogError(false);

    // Whatever was in flight is no longer for the account on screen; a hero
    // response that lands after this must not be painted.
    activeOwnerKeyRef.current = null;

    if (mode === "logout") {
      clearCatalogSnapshot();
      setVariantByGameId({});
      setCatalogSelectedSortId("relevance");
      setCatalogSelectedFilterIds([]);
      setSelectedGameId("");
      return;
    }

    setRegions([]);
    if (options?.clearFeatured) {
      featuredOwnerRef.current = null;
      applyFeaturedGames([]);
    }
  }, [resetStorePanels]);

  const loadSubscriptionInfo = useCallback(
    async (session: AuthSession): Promise<void> => {
      const token = session.tokens.idToken ?? session.tokens.accessToken;
      const subscription = await window.openNow.fetchSubscription({
        token,
        providerStreamingBaseUrl: session.provider.streamingServiceUrl,
        userId: session.user.userId,
      });
      setSubscriptionInfo(subscription);
    },
    [],
  );

  const loadGames = useCallback(async (
    targetSource: "main" | "library",
    options?: { background?: boolean },
  ) => {
    const setLoading = targetSource === "main" ? setIsLoadingCatalog : setIsLoadingLibrary;
    const loadId = targetSource === "main"
      ? ++catalogLoadIdRef.current
      : ++libraryLoadIdRef.current;
    if (!options?.background) {
      setLoading(true);
    }
    try {
      const token = authSession?.tokens.idToken ?? authSession?.tokens.accessToken;
      const userId = authSession?.user.userId;
      const baseUrl = effectiveStreamingBaseUrl;
      const proxyUrl = activeSessionProxyUrl;
      if (!token || !userId) {
        return;
      }

      if (targetSource === "main") {
        const catalogResult = await window.openNow.browseCatalog({
          token,
          userId,
          providerStreamingBaseUrl: baseUrl,
          proxyUrl,
          searchQuery,
          sortId: catalogSelectedSortId,
          filterIds: catalogSelectedFilterIds,
        });
        if (loadId !== catalogLoadIdRef.current) {
          return; // a newer catalog request is in flight or already applied
        }
        applyCatalogBrowseResult(catalogResult);
        if (featuredGames.length === 0) {
          // `loadId` alone is not enough to guard the hero: it only proves the
          // *catalogue* request is still the newest one. An account switch
          // mid-flight (`A → B`) bumps the runtime-load generation, not this
          // counter, so a slow refresh started for A could land after B is on
          // screen and paint A's titles with no owner stamp — and if B's own
          // featured request then failed, nothing would ever correct it.
          // Compare the identity the request was made for against the identity
          // that is current now, and drop the response otherwise.
          const requestOwnerKey = authSession
            ? featuredOwnerKey(authSession)
            : featuredOwnerKeyFor(userId, baseUrl);
          void window.openNow.fetchFeaturedGames({ token, userId, providerStreamingBaseUrl: baseUrl, proxyUrl }).then((featured) => {
            if (loadId !== catalogLoadIdRef.current || featured.length === 0) return;
            if (!canPaintFeaturedResponse(requestOwnerKey, activeOwnerKeyRef.current)) return;
            featuredOwnerRef.current = requestOwnerKey;
            applyFeaturedGames(featured);
          }).catch((error) => {
            console.warn("Featured games refresh failed:", error);
          });
        }
        return;
      }

      const result = await window.openNow.fetchLibraryGames({ token, userId, providerStreamingBaseUrl: baseUrl, proxyUrl });
      if (loadId !== libraryLoadIdRef.current) {
        return; // a newer library request is in flight or already applied
      }
      setLibraryGames(result);
      setSelectedGameId((previous) => result.some((game) => game.id === previous) ? previous : (result[0]?.id ?? ""));
      applyVariantSelections(result);
    } catch (error) {
      console.error("Failed to load games:", error);
      if (targetSource === "main" && loadId === catalogLoadIdRef.current) {
        setCatalogError(true);
      }
    } finally {
      const stillLatest = targetSource === "main"
        ? loadId === catalogLoadIdRef.current
        : loadId === libraryLoadIdRef.current;
      if (!options?.background && stillLatest) {
        setLoading(false);
      }
    }
  }, [activeSessionProxyUrl, applyCatalogBrowseResult, applyVariantSelections, authSession, effectiveStreamingBaseUrl, featuredGames.length, searchQuery, catalogFilterKey, catalogSelectedSortId]);

  /**
   * A cancelled launch (or a network blip during one) must not leave the Home
   * shelf permanently empty: the visitor comes back to the tab and gets
   * nothing with no way to retry. Reloading on visibility restore is cheap —
   * the catalogue request is the same one a navigation would issue — and it
   * self-heals the case where the first attempt was refused or dropped.
   */
  useEffect(() => {
    if (!authSession || currentPage !== "home" || isInitializing) return undefined;
    const onVisible = (): void => {
      if (document.visibilityState !== "visible") return;
      if (games.length > 0 || isLoadingCatalog) return;
      void loadGames("main", { background: false });
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [authSession, currentPage, games.length, isInitializing, isLoadingCatalog, loadGames]);

  const loadStorePanels = useCallback(async (options?: { force?: boolean; background?: boolean }) => {
    const session = authSession;
    if (!session) return;

    const token = session.tokens.idToken ?? session.tokens.accessToken;
    if (!token) return;

    const contextKey = `${session.user.userId}\0${effectiveStreamingBaseUrl}\0${getSessionProxyUiScope(activeSessionProxyUrl)}`;
    if (!options?.force && storePanelsLoadedContextRef.current === contextKey) return;

    const loadId = ++storePanelsLoadIdRef.current;
    const isCurrentLoad = (): boolean => storePanelsLoadIdRef.current === loadId;
    if (!options?.background) setIsLoadingStorePanels(true);
    try {
      const panels = await window.openNow.fetchStorePanels({
        token,
        providerStreamingBaseUrl: effectiveStreamingBaseUrl,
        proxyUrl: activeSessionProxyUrl,
      });
      if (!isCurrentLoad()) return;
      const panelGames = flattenStorePanelGames(panels);
      storePanelsLoadedContextRef.current = contextKey;
      setStorePanels(panels);
      setSelectedGameId((previous) => panelGames.some((game) => game.id === previous) ? previous : (panelGames[0]?.id ?? ""));
      setVariantByGameId((previous) => {
        const next = { ...previous };
        for (const game of panelGames) {
          next[game.id] = defaultVariantId(game);
        }
        return next;
      });
    } catch (error) {
      if (!isCurrentLoad()) return;
      console.error("Failed to load Store panels:", error);
      storePanelsLoadedContextRef.current = "";
      setStorePanels([]);
    } finally {
      if (isCurrentLoad() && !options?.background) setIsLoadingStorePanels(false);
    }
  }, [activeSessionProxyUrl, authSession, effectiveStreamingBaseUrl]);

  const handleMarkGameOwned = useCallback(async (game: GameInfo, selectedVariantId?: string): Promise<void> => {
    const session = authSession;
    const token = session?.tokens.idToken ?? session?.tokens.accessToken;
    const userId = session?.user.userId;
    if (!token || !userId) {
      setCatalogActionNotice({ tone: "warn", text: t("errors.markOwnedSignInRequired") });
      return;
    }

    const selectedVariant = getSelectedVariant(game, selectedVariantId ?? variantByGameId[game.id] ?? defaultVariantId(game));
    const variantId = selectedVariant?.id ?? selectedVariantId;
    if (!variantId) {
      setCatalogActionNotice({ tone: "warn", text: t("errors.markOwnedMissingVariant") });
      return;
    }
    if (markOwnedInFlightByVariantId[variantId]) {
      return;
    }

    setMarkOwnedInFlightByVariantId((previous) => ({ ...previous, [variantId]: true }));
    try {
      await window.openNow.markGameOwned({
        token,
        userId,
        providerStreamingBaseUrl: effectiveStreamingBaseUrl,
        proxyUrl: activeSessionProxyUrl,
        variantId,
      });

      setVariantByGameId((previous) => ({ ...previous, [game.id]: variantId }));
      setGames((previous) => markGameOwnedInList(previous, game, variantId));
      applyFeaturedGames(markGameOwnedInList(latestFeaturedGamesRef.current, game, variantId));
      setLibraryGames((previous) => upsertMarkedOwnedLibraryGame(previous, game, variantId));
      setStorePanels((previous) => markGameOwnedInPanels(previous, game, variantId));
      setCatalogActionNotice({ tone: "success", text: t("games.markOwned.success", { title: game.title }) });

      void loadGames("main", { background: true });
      void loadGames("library", { background: true });
      void loadStorePanels({ force: true, background: true });
    } catch (error) {
      console.error("Failed to mark game as owned:", error);
      setCatalogActionNotice({
        tone: "warn",
        text: error instanceof Error && error.message
          ? t("errors.markOwnedFailedWithReason", { reason: error.message })
          : t("errors.markOwnedFailed"),
      });
    } finally {
      setMarkOwnedInFlightByVariantId((previous) => {
        const next = { ...previous };
        delete next[variantId];
        return next;
      });
    }
  }, [
    activeSessionProxyUrl,
    authSession,
    effectiveStreamingBaseUrl,
    loadGames,
    loadStorePanels,
    markOwnedInFlightByVariantId,
    t,
    variantByGameId,
  ]);

  const storePanelGames = useMemo(() => flattenStorePanelGames(storePanels), [storePanels]);
  const allKnownGames = useMemo(() => [...games, ...libraryGames, ...storePanelGames], [games, libraryGames, storePanelGames]);

  useEffect(() => {
    if (storePanelGames.length === 0 || libraryGames.length === 0) return;
    setVariantByGameId((previous) => {
      let changed = false;
      const next = { ...previous };
      for (const game of storePanelGames) {
        const libraryVariantId = getLibrarySelectedVariantId(game, libraryGames);
        if (libraryVariantId && next[game.id] !== libraryVariantId) {
          next[game.id] = libraryVariantId;
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [libraryGames, storePanelGames]);

  useEffect(() => {
    if (!authSession || currentPage !== "home" || effectiveControllerMode || isInitializing) {
      return;
    }
    const queryKey = buildProxyAwareCatalogQueryKey(searchQuery, catalogSelectedFilterIds, catalogSelectedSortId, activeSessionProxyUrl);
    if (
      lastCatalogQueryRef.current === queryKey
      && lastCatalogProxyUrlRef.current === activeSessionProxyUrl
      && games.length > 0
    ) {
      return;
    }
    lastCatalogQueryRef.current = queryKey;
    lastCatalogProxyUrlRef.current = activeSessionProxyUrl;

    const handle = window.setTimeout(() => {
      void loadGames("main", { background: games.length > 0 });
    }, searchQuery.trim() ? 220 : 0);
    return () => window.clearTimeout(handle);
  }, [
    authSession,
    currentPage,
    games.length,
    isInitializing,
    loadGames,
    searchQuery,
    activeSessionProxyUrl,
    catalogFilterKey,
    catalogSelectedSortId,
    effectiveControllerMode,
  ]);

  useEffect(() => {
    if (!authSession || currentPage !== "home" || !effectiveControllerMode) {
      return;
    }
    void loadStorePanels();
  }, [authSession, currentPage, loadStorePanels, effectiveControllerMode]);

  useEffect(() => {
    if (!catalogActionNotice) return;
    const timer = window.setTimeout(() => {
      setCatalogActionNotice((current) => (current === catalogActionNotice ? null : current));
    }, 4500);
    return () => window.clearTimeout(timer);
  }, [catalogActionNotice]);

  useEffect(() => {
    saveCatalogPreferences({ sortId: catalogSelectedSortId, filterIds: catalogSelectedFilterIds });
  }, [catalogSelectedSortId, catalogSelectedFilterIds]);

  const handleSelectGameVariant = useCallback((gameId: string, variantId: string): void => {
    setVariantByGameId((prev) => {
      if (prev[gameId] === variantId) {
        return prev;
      }
      const next = { ...prev, [gameId]: variantId };
      try {
        localStorage.setItem(VARIANT_SELECTION_LOCALSTORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const handleToggleCatalogFilter = useCallback((filterId: string): void => {
    setCatalogSelectedFilterIds((previous) => (
      previous.includes(filterId)
        ? previous.filter((value) => value !== filterId)
        : [...previous, filterId]
    ));
  }, []);

  return {
    games,
    featuredGames,
    isLoadingFeaturedGames,
    storePanels,
    libraryGames,
    searchQuery,
    setSearchQuery,
    selectedGameId,
    setSelectedGameId,
    variantByGameId,
    setVariantByGameId,
    isLoadingCatalog,
    catalogError,
    isLoadingLibrary,
    isLoadingStorePanels,
    catalogFilterGroups,
    catalogSortOptions,
    catalogSelectedSortId,
    setCatalogSelectedSortId,
    catalogSelectedFilterIds,
    setCatalogSelectedFilterIds,
    catalogTotalCount,
    catalogSupportedCount,
    catalogFilterKey,
    markOwnedInFlightByVariantId,
    catalogActionNotice,
    setCatalogActionNotice,
    regions,
    setRegions,
    subscriptionInfo,
    setSubscriptionInfo,
    storePanelGames,
    allKnownGames,
    resetStorePanels,
    applyVariantSelections,
    hydrateCatalogSnapshot,
    loadSessionRuntimeData,
    clearSessionCatalog,
    loadGames,
    loadStorePanels,
    handleMarkGameOwned,
    handleSelectGameVariant,
    handleToggleCatalogFilter,
    loadSubscriptionInfo,
  };
}
