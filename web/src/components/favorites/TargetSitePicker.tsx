/**
 * TargetSitePicker (L-09): the Transfer site target, as a searchable
 * list instead of a 454-option native select. Type to narrow by site
 * name; arrow keys + Enter pick (cmdk listbox semantics).
 *
 * Ranking (pure, `rankTransferTargets`): sites whose catalog is
 * installed come first — the mapping matches the title against the
 * target's catalog, so those are the ones that can succeed — then the
 * other sites, and Adult sites last in their own group (SFW first; adult
 * is opt-in, story 29). A→Z inside each group.
 */
import { useMemo, useState, type ReactElement } from 'react';
import { Command as CommandPrimitive } from 'cmdk';
import { Check, SearchIcon } from 'lucide-react';
import { Command, CommandEmpty, CommandGroup, CommandItem, CommandList } from '@/components/ui/command';
import type { ModuleSummaryT } from '../../api/hooks';
import { isAdultCategory } from '../../state/module-facets';
import { cn } from 'cn';

export interface TransferTargetGroup {
  readonly label: 'Catalog ready' | 'No catalog yet' | 'Adult';
  readonly sites: readonly ModuleSummaryT[];
}

export function rankTransferTargets(
  modules: readonly ModuleSummaryT[],
  excludeModuleId: string | undefined,
  query: string,
): readonly TransferTargetGroup[] {
  const needle = query.trim().toLowerCase();
  const byName = (a: ModuleSummaryT, b: ModuleSummaryT): number =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  const candidates = modules.filter(
    (module): boolean =>
      module.id !== excludeModuleId && (needle === '' || module.name.toLowerCase().includes(needle)),
  );
  const ready: ModuleSummaryT[] = [];
  const noCatalog: ModuleSummaryT[] = [];
  const adult: ModuleSummaryT[] = [];
  for (const module of candidates) {
    if (isAdultCategory(module.category)) adult.push(module);
    else if (module.catalogInstalled) ready.push(module);
    else noCatalog.push(module);
  }
  adult.sort((a, b): number => Number(b.catalogInstalled) - Number(a.catalogInstalled) || byName(a, b));
  const groups: TransferTargetGroup[] = [
    { label: 'Catalog ready', sites: ready.sort(byName) },
    { label: 'No catalog yet', sites: noCatalog.sort(byName) },
    { label: 'Adult', sites: adult },
  ];
  return groups.filter((group): boolean => group.sites.length > 0);
}

export function TargetSitePicker(props: {
  readonly modules: readonly ModuleSummaryT[];
  /** The favorite's current site (never a target). */
  readonly excludeModuleId: string | undefined;
  readonly value: string;
  readonly onChange: (moduleId: string) => void;
}): ReactElement {
  const [query, setQuery] = useState('');
  const groups = useMemo(
    (): readonly TransferTargetGroup[] => rankTransferTargets(props.modules, props.excludeModuleId, query),
    [props.modules, props.excludeModuleId, query],
  );
  const selected = props.modules.find((module): boolean => module.id === props.value);
  return (
    <div className="grid gap-1.5" data-testid="transfer-target-picker">
      <span className="text-sm font-medium" id="transfer-target-label">
        Transfer to
        {selected !== undefined ? (
          <span className="ml-2 font-normal text-muted-foreground" data-testid="transfer-target-selected">
            {selected.name}
          </span>
        ) : null}
      </span>
      <Command shouldFilter={false} className="rounded-md border" label="Target site">
        <div className="flex items-center gap-2 border-b px-3">
          <SearchIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <CommandPrimitive.Input
            value={query}
            onValueChange={setQuery}
            placeholder="Search sites…"
            aria-label="Target site"
            aria-describedby="transfer-target-label"
            data-testid="transfer-target-search"
            className="flex h-10 w-full bg-transparent text-sm outline-hidden placeholder:text-muted-foreground max-md:min-h-touch-target"
          />
        </div>
        <CommandList className="max-h-56">
          <CommandEmpty>No site matches “{query.trim()}”.</CommandEmpty>
          {groups.map(
            (group): ReactElement => (
              <CommandGroup key={group.label} heading={`${group.label} (${String(group.sites.length)})`}>
                {group.sites.map(
                  (module): ReactElement => (
                    <CommandItem
                      key={module.id}
                      value={module.id}
                      onSelect={(): void => {
                        props.onChange(module.id);
                      }}
                      data-testid={`transfer-target-option-${module.id}`}
                      data-checked={module.id === props.value ? 'true' : undefined}
                    >
                      <Check
                        aria-hidden="true"
                        className={cn('size-4', module.id === props.value ? 'opacity-100' : 'opacity-0')}
                      />
                      {module.name}
                    </CommandItem>
                  ),
                )}
              </CommandGroup>
            ),
          )}
        </CommandList>
      </Command>
    </div>
  );
}
