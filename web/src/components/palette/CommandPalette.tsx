/**
 * CommandPalette (Cmd/Ctrl+K, R5 web-native IA): the vendored cmdk
 * dialog (components/ui/command.tsx) composed over existing surfaces —
 * NO new API. Four action families:
 *
 *   Navigate      — the SIX primary destinations (I4,
 *                   tsk-surging-deckhand-recants: the same set as the
 *                   shell's NAV_TABS — bottom bar, desktop tabs and
 *                   palette agree; library is the Downloads
 *                   destination's segment, one hop from the Downloads
 *                   item)
 *   Sites         — jump-to-site: searches the FULL module registry by
 *                   name or category (all 454, not just enabled — but
 *                   only enabled, non-broken rows are selectable, the
 *                   same gating as the site picker) → opens its entries
 *   Recent manga  — the shared recents store (localStorage, capped +
 *                   deduped; cleared from the search home rows)
 *   Actions       — 'Add manga by URL' ([crystal-nectar-pricks] D1 §2
 *                   ENTER: paste-URL — the URL-shaped query or the
 *                   clipboard lands in the search home's paste box,
 *                   the ONE preview/follow flow), 'Sync all catalogs',
 *                   'Check favorites for new chapters', 'Toggle theme'
 *
 * Ephemeral BY DESIGN: the palette's open state and query are React
 * state — never URL-synced (the query resets on every open; only the
 * executed action writes the URL). Radix Dialog owns the focus trap +
 * Esc; cmdk owns the combobox semantics (input role=combobox, list
 * role=listbox, items role=option) and arrow-key selection.
 */
import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  BookOpenText,
  Bookmark,
  Download,
  Heart,
  Inbox,
  Link2,
  Pause,
  Play,
  RefreshCw,
  Search,
  Settings,
  TriangleAlert,
} from 'lucide-react';
import { toast } from 'sonner';
import { navigate, navigateToManga, type RouteName } from '../../router';
import {
  syncAllFailureSummary,
  useFavorites,
  useFavoritesCheckBatch,
  useJobBulkAction,
  useModules,
  useSyncAllCatalogs,
  type FavoriteT,
} from '../../api/hooks';
import { promptInstall, useInstallAvailability } from '../../state/pwa-install';
import { useRecentManga, type RecentManga } from '../../state/recents';
import { useTheme } from '../../state/theme';
import { armPasteUrl, normalizePastedUrl } from '../../state/paste-url-arm';
import { categoryLabel } from '../../state/module-facets';
import { siteRowDisabledReason } from '@/components/SiteRow';
import {
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';

/**
 * The rule between palette groups is the group's own top border, not a
 * <CommandSeparator>: cmdk renders that as role="separator" inside
 * role="listbox", which may own only options and groups (axe
 * aria-required-children, critical — story 28).
 */
const GROUP_RULE = 'border-t border-border';

/** Registry search hits rendered per query (the 454-row list stays fast). */
const SITE_RESULTS_CAP = 20;

/**
 * The palette's Navigate group — MUST mirror the shell's NAV_TABS set
 * (I4 agreement: bottom bar, desktop tabs and palette carry the same
 * six destinations; pinned by web/test/primary-nav.test.tsx).
 */
export const NAV_ITEMS: readonly {
  readonly name: RouteName;
  readonly label: string;
  readonly icon: typeof BookOpenText;
}[] = [
  { name: 'inbox', label: 'Inbox', icon: Inbox },
  { name: 'browse', label: 'Browse', icon: BookOpenText },
  { name: 'favorites', label: 'Favorites', icon: Heart },
  { name: 'downloads', label: 'Downloads', icon: Download },
  { name: 'attention', label: 'Attention', icon: TriangleAlert },
  { name: 'settings', label: 'Settings', icon: Settings },
];

function matchModule(
  module: { readonly name: string; readonly category: string },
  needle: string,
): boolean {
  if (needle === '') return true;
  return (
    module.name.toLowerCase().includes(needle) ||
    module.category.toLowerCase().includes(needle) ||
    categoryLabel(module.category).toLowerCase().includes(needle)
  );
}

function openRecentManga(manga: RecentManga): void {
  navigateToManga({
    module: manga.moduleId,
    url: manga.url,
    title: manga.title,
    ...(manga.catalogId !== undefined ? { catalog: manga.catalogId } : {}),
  });
}

export function CommandPalette(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}): ReactElement {
  // Ephemeral query — resets on every open (never URL-synced).
  const [query, setQuery] = useState('');
  useEffect((): void => {
    if (props.open) {
      setQuery('');
    }
  }, [props.open]);

  const modules = useModules();
  const recentManga = useRecentManga();
  const syncAll = useSyncAllCatalogs();
  const checkFavorites = useFavoritesCheckBatch();
  const queryClient = useQueryClient();
  const { toggleTheme } = useTheme();
  // R5 arrival: the install action exists ONLY when the browser fired
  // beforeinstallprompt (hidden on iOS Safari/Firefox by design).
  const install = useInstallAvailability();
  // D-29: the palette also finds followed series and runs the queue
  // (fetched only while the palette is open)
  const favorites = useFavorites(props.open);
  const bulk = useJobBulkAction();

  const close = (): void => {
    props.onOpenChange(false);
  };

  const runAndClose = (action: () => void): void => {
    action();
    close();
  };

  // Jump-to-site: the FULL registry searched by name/category — the
  // whole 454, one flat list capped per query (registry order).
  const needle: string = query.trim().toLowerCase();
  // [crystal-nectar-pricks] a URL-shaped query (pasted into the
  // palette) routes to Add-by-URL instead of the site matcher.
  const urlShaped: boolean = normalizePastedUrl(query) !== undefined;
  const siteHits = useMemo(
    (): readonly {
      readonly id: string;
      readonly name: string;
      readonly category: string;
      readonly enabled: boolean;
      readonly brokenReason: string | undefined;
    }[] =>
      (modules.data?.modules ?? [])
        .filter((module): boolean => matchModule(module, needle))
        .slice(0, SITE_RESULTS_CAP)
        .map((module): {
          readonly id: string;
          readonly name: string;
          readonly category: string;
          readonly enabled: boolean;
          readonly brokenReason: string | undefined;
        } => ({
          id: module.id,
          name: module.name,
          category: module.category,
          enabled: module.enabled,
          brokenReason: siteRowDisabledReason(module),
        })),
    [modules.data, needle],
  );

  const favoriteHits = useMemo(
    (): readonly FavoriteT[] =>
      needle === ''
        ? []
        : (favorites.data?.favorites ?? [])
            .filter((favorite): boolean => (favorite.title ?? favorite.url).toLowerCase().includes(needle))
            .slice(0, SITE_RESULTS_CAP),
    [favorites.data, needle],
  );

  const onBulk = (action: 'pause' | 'resume'): void => {
    bulk.mutate(
      { action, scope: 'all' },
      {
        onSuccess: (result): void => {
          void queryClient.invalidateQueries({ queryKey: ['jobs'] });
          const n = result.affected;
          toast.success(
            action === 'pause'
              ? `Paused ${String(n)} ${n === 1 ? 'download' : 'downloads'}.`
              : `Resumed ${String(n)} ${n === 1 ? 'download' : 'downloads'}.`,
          );
        },
        onError: (error): void => {
          toast.error(`${action === 'pause' ? 'Pause' : 'Resume'} all failed: ${error.message}`);
        },
      },
    );
  };

  const onSyncAll = (): void => {
    toast.message('Syncing all catalogs…');
    syncAll.mutate(undefined, {
      onSuccess: (result): void => {
        const updated = result.results.filter((row): boolean => row.state === 'updated').length;
        toast.success(`Catalog sync finished: ${String(updated)} updated`);
      },
      onError: (error): void => {
        toast.error(syncAllFailureSummary(error));
      },
    });
  };

  /**
   * [crystal-nectar-pricks] Add-by-URL: the palette is a LAUNCHER, not
   * a second form — the URL-shaped query (else the clipboard) arms the
   * search home's paste box, where the one preview/follow flow lives.
   * Nothing to resolve from → the palette STAYS OPEN (toast) so the
   * user can paste into it first.
   */
  const onAddByUrl = (): void => {
    void (async (): Promise<void> => {
      let target: string | undefined = normalizePastedUrl(query);
      if (target === undefined) {
        try {
          target = normalizePastedUrl(await globalThis.navigator.clipboard.readText());
        } catch {
          target = undefined;
        }
      }
      if (target === undefined) {
        toast.error('Paste (or type) a manga URL first, then pick Add manga by URL.');
        return;
      }
      navigate('browse', {});
      armPasteUrl(target);
      close();
    })();
  };

  const onCheckFavorites = (): void => {
    toast.message('Checking favorites for new chapters…');
    checkFavorites.mutate('all', {
      onSuccess: (result): void => {
        const withNew = result.results.filter((row): boolean => row.newChapters.length > 0).length;
        // [UX-AUDIT CommandPalette] surface, don't dead-end: the check
        // results live on the Favorites tab (new-chapter badges + the
        // per-row decisions) — refresh the list and land the user
        // there instead of a toast that goes nowhere.
        void queryClient.invalidateQueries({ queryKey: ['favorites'] });
        navigate('favorites', {});
        toast.success(
          withNew > 0
            ? `Favorites check finished: ${String(withNew)} with new chapters; opening Favorites`
            : 'Favorites check finished: no new chapters; opening Favorites',
        );
      },
      onError: (): void => {
        toast.error('Favorites check failed');
      },
    });
  };

  return (
    <CommandDialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title="Command palette"
      description="Search commands, sites and recent manga."
    >
      <CommandInput
        placeholder="Type a command, a site, or a title…"
        value={query}
        onValueChange={setQuery}
        data-testid="palette-input"
      />
      <CommandList data-testid="palette-list" empty="No results found.">
        <CommandGroup heading="Navigate">
          {NAV_ITEMS.map((item): ReactElement => {
            const Icon = item.icon;
            return (
              <CommandItem
                key={item.name}
                value={`Go to ${item.label}`}
                onSelect={(): void => {
                  runAndClose((): void => {
                    navigate(item.name, {});
                  });
                }}
                data-testid={`palette-nav-${item.name}`}
              >
                <Icon aria-hidden="true" />
                {item.label}
              </CommandItem>
            );
          })}
        </CommandGroup>

        {recentManga.length > 0 ? (
          <>
            <CommandGroup heading="Recent manga" className={GROUP_RULE}>
              {recentManga.map((manga): ReactElement => (
                <CommandItem
                  key={`${manga.moduleId}-${manga.url}`}
                  value={`Open ${manga.title}`}
                  onSelect={(): void => {
                    runAndClose((): void => {
                      openRecentManga(manga);
                    });
                  }}
                  data-testid="palette-recent-manga"
                >
                  <Bookmark aria-hidden="true" />
                  <span className="max-w-80 truncate">{manga.title}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        ) : null}

        {needle !== '' && !urlShaped && favoriteHits.length > 0 ? (
          <>
            <CommandGroup heading="Favorites" className={GROUP_RULE}>
              {favoriteHits.map((favorite): ReactElement => (
                <CommandItem
                  key={favorite.id}
                  // [1.0 battery DSK-01] the title LEADS the value: cmdk
                  // scores a match at the start highest, so the series
                  // the user typed outranks a site whose name merely
                  // contains it ("Read One Piece").
                  value={`${favorite.title ?? favorite.url} (followed)`}
                  keywords={['Open followed']}
                  onSelect={(): void => {
                    runAndClose((): void => {
                      navigateToManga({
                        module: favorite.moduleId,
                        url: favorite.url,
                        ...(favorite.title !== null ? { title: favorite.title } : {}),
                      });
                    });
                  }}
                  data-testid="palette-favorite"
                >
                  <Heart aria-hidden="true" />
                  <span className="max-w-80 truncate">{favorite.title ?? favorite.url}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        ) : null}

        {needle !== '' ? (
          <>
            <CommandGroup heading="Sites" className={GROUP_RULE}>
              {siteHits.map((site): ReactElement => (
                <CommandItem
                  key={site.id}
                  value={`Open ${site.name} (${categoryLabel(site.category)})`}
                  disabled={!site.enabled || site.brokenReason !== undefined}
                  onSelect={(): void => {
                    runAndClose((): void => {
                      navigate('browse', { site: site.id });
                    });
                  }}
                  data-testid="palette-site"
                >
                  <Search aria-hidden="true" />
                  <span>{site.name}</span>
                  <span className="text-xs text-muted-foreground">{categoryLabel(site.category)}</span>
                  {!site.enabled || site.brokenReason !== undefined ? (
                    <span className="text-xs text-muted-foreground">unavailable</span>
                  ) : null}
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        ) : null}

        {needle !== '' && !urlShaped ? (
          <>
            {/* D-29: never a dead end — the query searches every site. The
             * value carries the query so cmdk's filter always keeps it. */}
            <CommandGroup heading="Search" className={GROUP_RULE}>
              <CommandItem
                value={`Search all sites for ${query.trim()}`}
                keywords={[query.trim()]}
                onSelect={(): void => {
                  runAndClose((): void => {
                    navigate('browse', { q: query.trim() });
                  });
                }}
                data-testid="palette-search-all"
              >
                <Search aria-hidden="true" />
                Search all sites for “{query.trim()}”
              </CommandItem>
            </CommandGroup>
          </>
        ) : null}

        <CommandGroup heading="Actions" className={GROUP_RULE}>
          {/* [crystal-nectar-pricks] the universal front door from the
           * palette: a URL-shaped query folds INTO the item's value —
           * cmdk's fuzzy filter scores the pasted URL against it (a
           * bare label scores zero and the item would vanish; keywords
           * alone re-register too late to survive the search-change
           * recompute — the value prop re-registers in the same
           * commit, empirically the seam that holds). */}
          <CommandItem
            value={`Add manga by URL${urlShaped ? ` ${query.trim()}` : ''}`}
            keywords={urlShaped ? [query.trim()] : ['paste', 'follow']}
            onSelect={(): void => {
              onAddByUrl();
            }}
            data-testid="palette-action-add-by-url"
          >
            <Link2 aria-hidden="true" />
            Add manga by URL
            {urlShaped ? (
              <span className="max-w-72 truncate text-xs text-muted-foreground" data-testid="palette-add-by-url-target">
                {query.trim()}
              </span>
            ) : null}
          </CommandItem>
          {install.available && !install.installed ? (
            <CommandItem
              value="Install app"
              onSelect={(): void => {
                runAndClose((): void => {
                  void promptInstall().then((outcome): void => {
                    if (outcome === 'accepted') {
                      toast.success('FMD Web installed: find it on your home screen / desktop.');
                    } else if (outcome === 'dismissed') {
                      toast.message('Install dismissed: the browser re-offers after its cooldown.');
                    }
                  });
                });
              }}
              data-testid="palette-action-install-app"
            >
              <Download aria-hidden="true" />
              Install app
            </CommandItem>
          ) : null}
          <CommandItem
            value="Sync all catalogs"
            onSelect={(): void => {
              runAndClose(onSyncAll);
            }}
            data-testid="palette-action-sync-all"
          >
            <RefreshCw aria-hidden="true" />
            Sync all catalogs
          </CommandItem>
          <CommandItem
            value="Check favorites for new chapters"
            onSelect={(): void => {
              runAndClose(onCheckFavorites);
            }}
            data-testid="palette-action-check-favorites"
          >
            <Heart aria-hidden="true" />
            Check favorites for new chapters
          </CommandItem>
          <CommandItem
            value="Pause all downloads"
            keywords={['stop', 'queue']}
            onSelect={(): void => {
              runAndClose((): void => {
                onBulk('pause');
              });
            }}
            data-testid="palette-action-pause-all"
          >
            <Pause aria-hidden="true" />
            Pause all downloads
          </CommandItem>
          <CommandItem
            value="Resume all downloads"
            keywords={['start', 'queue']}
            onSelect={(): void => {
              runAndClose((): void => {
                onBulk('resume');
              });
            }}
            data-testid="palette-action-resume-all"
          >
            <Play aria-hidden="true" />
            Resume all downloads
          </CommandItem>
          <CommandItem
            value="Toggle theme"
            onSelect={(): void => {
              runAndClose((): void => {
                toggleTheme();
              });
            }}
            data-testid="palette-action-toggle-theme"
          >
            <Settings aria-hidden="true" />
            Toggle theme
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
