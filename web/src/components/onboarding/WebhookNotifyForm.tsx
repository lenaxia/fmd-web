/**
 * WebhookNotifyForm ([salted-pintail-shines] step 3 — Notify): the
 * webhook settings surface — url + optional secret + the test-send
 * action, over the EXISTING endpoints (PUT /api/settings/webhook
 * full-group replacement; POST /api/settings/webhook/test). ONE
 * component, TWO mounts ([tsk-weathered-marsh-generates]): embedded in
 * the welcome flow's step 3, and its PERMANENT Settings home
 * (`?section=webhook` — reachable outside the flow; the flow's step is
 * a subset of the same surface, never a second one). The per-event
 * toggles render on the Settings mount only (story 23); the onboarding
 * step PUTs the CURRENT toggles so a save there never resets them.
 */
import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { Bell, SendHorizonal } from 'lucide-react';
import { toast } from 'sonner';
import { useSettings, useTestWebhook, useUpdateWebhookSettings, type WebhookSettingsT } from '../../api/hooks';
import { ErrorBanner } from '@/components/patterns/ErrorBanner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** Where the form is mounted — only the heading + testid prefix move. */
export type WebhookFormSurface = 'onboarding' | 'settings';

type WebhookEventsT = WebhookSettingsT['events'];
type WebhookEventKey = keyof WebhookEventsT;

const DEFAULT_EVENTS: WebhookEventsT = {
  chapterDownloaded: true,
  favoritesDigest: true,
  failureDigest: true,
  chapterNew: true,
  jobFailed: true,
  health: true,
};

/** The per-event switches (Settings mount), in delivery-pipe order. */
const EVENT_SWITCHES: ReadonlyArray<{ readonly key: WebhookEventKey; readonly event: string; readonly label: string }> = [
  { key: 'chapterNew', event: 'chapter.new', label: 'New chapters found by a check' },
  { key: 'chapterDownloaded', event: 'chapter.downloaded', label: 'Each downloaded chapter' },
  { key: 'favoritesDigest', event: 'favorites.digest', label: 'Summary after each check sweep' },
  { key: 'failureDigest', event: 'failure.digest', label: 'Check failures, grouped per site' },
  { key: 'jobFailed', event: 'job.failed', label: 'Download failures, grouped per site' },
  { key: 'health', event: 'health.*', label: 'Scheduled checks stopped or recovered' },
];

function sameEvents(a: WebhookEventsT, b: WebhookEventsT): boolean {
  return EVENT_SWITCHES.every(({ key }): boolean => a[key] === b[key]);
}

export function WebhookNotifyForm(props: {
  readonly surface?: WebhookFormSurface;
}): ReactElement {
  const surface: WebhookFormSurface = props.surface ?? 'onboarding';
  const id = (name: string): string => `${surface}-webhook-${name}`;
  const settings = useSettings();
  const update = useUpdateWebhookSettings();
  const test = useTestWebhook();

  const [url, setUrl] = useState('');
  // The stored secret is write-only (never returned): the field starts
  // empty, empty = keep the stored one; "Remove" sends '' (unsigned).
  const [secret, setSecret] = useState('');
  const [clearSecret, setClearSecret] = useState(false);
  const [seeded, setSeeded] = useState(false);
  const [events, setEvents] = useState<WebhookEventsT>(DEFAULT_EVENTS);

  // Seed the draft from the server snapshot once it lands; the group
  // is absent only against an older server — the form keeps the
  // off-state defaults and never crashes (the OutputDefaults posture).
  useEffect((): void => {
    const server: WebhookSettingsT | undefined = settings.data?.webhook;
    if (server !== undefined && !seeded) {
      setUrl(server.url);
      setEvents({ ...DEFAULT_EVENTS, ...server.events });
      setSeeded(true);
    }
  }, [settings.data, seeded]);

  const savedUrl: string = settings.data?.webhook?.url ?? '';
  // A sealed-but-unreadable secret (story 49: its key is missing) is
  // STORED: an unchanged URL keeps it, exactly like a usable one.
  const secretUnreadable: boolean = settings.data?.webhook?.secretState === 'sealed-unreadable';
  const secretSet: boolean = (settings.data?.webhook?.secretSet ?? false) || secretUnreadable;
  const savedEvents: WebhookEventsT = { ...DEFAULT_EVENTS, ...settings.data?.webhook?.events };
  const eventsDirty: boolean = surface === 'settings' && !sameEvents(events, savedEvents);
  const dirty: boolean = seeded && (url !== savedUrl || secret.trim() !== '' || clearSecret || eventsDirty);

  const onSave = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const current: WebhookSettingsT | undefined = settings.data?.webhook;
    update.mutate(
      {
        url: url.trim(),
        ...(secret.trim() !== '' ? { secret: secret.trim() } : clearSecret ? { secret: '' } : {}),
        // Settings edits the toggles; onboarding carries the stored ones.
        events: surface === 'settings' ? events : { ...DEFAULT_EVENTS, ...current?.events },
      },
      {
        onSuccess: (): void => {
          setSecret('');
          setClearSecret(false);
          toast.success(url.trim() === '' ? 'Webhook cleared.' : 'Webhook saved.');
        },
        onError: (): void => {
          toast.error('Saving the webhook failed; try again in a moment.');
        },
      },
    );
  };

  const onTestSend = (): void => {
    test.mutate(undefined, {
      onSuccess: (report): void => {
        if (report.delivered) {
          toast.success(`Test delivered (${String(report.attempts)} attempt${report.attempts === 1 ? '' : 's'}).`);
        } else {
          toast.error(
            `Test not delivered after ${String(report.attempts)} attempt${report.attempts === 1 ? '' : 's'}${
              report.error !== undefined ? ` — ${report.error}` : report.status !== undefined ? ` — HTTP ${String(report.status)}` : ''
            }`,
          );
        }
      },
      onError: (): void => {
        toast.error('The test send failed; try again in a moment.');
      },
    });
  };

  return (
    <form
      className="grid max-w-xl gap-3"
      aria-label={surface === 'settings' ? 'Webhook settings' : 'Notify webhook'}
      data-testid={id('form')}
      onSubmit={onSave}
    >
      {surface === 'settings' ? (
        <div className="grid gap-1">
          <h2 className="mb-1 text-lg font-semibold">Webhook</h2>
          <p className="mb-1 text-sm text-muted-foreground">
            One outbound webhook for job events — new chapters, check digests, failures. Optional
            in setup, permanent here.
          </p>
        </div>
      ) : null}
      <label htmlFor={id('url')} className="grid gap-1 text-sm font-medium">
        Webhook URL (optional — leave empty to skip notifications)
        <Input
          id={id('url')}
          name="url"
          type="url"
          placeholder="https://example.com/hook"
          data-testid={id('url')}
          value={url}
          disabled={settings.isPending}
          onChange={(event): void => {
            setUrl(event.target.value);
          }}
        />
      </label>
      <label htmlFor={id('secret')} className="grid gap-1 text-sm font-medium">
        Signing secret (optional)
        <Input
          id={id('secret')}
          name="secret"
          type="password"
          placeholder={
            secretUnreadable
              ? 'A secret is stored but unreadable — type a new one to replace it'
              : secretSet
                ? 'A secret is stored — type a new one to replace it'
                : 'HMAC-SHA256 signs every delivery'
          }
          data-testid={id('secret')}
          value={secret}
          autoComplete="new-password"
          disabled={settings.isPending || clearSecret}
          onChange={(event): void => {
            setSecret(event.target.value);
          }}
        />
      </label>
      {secretUnreadable ? (
        <p className="text-xs text-destructive" data-testid={id('secret-unreadable')}>
          The stored secret can&apos;t be read: the key that sealed it (FMD_WEB_SECRET or the data dir&apos;s
          secret.key) is missing, so deliveries go out unsigned. Restore the key to bring it back, or enter a new
          secret.
        </p>
      ) : null}
      {secretSet && url.trim() !== savedUrl && secret.trim() === '' && !clearSecret ? (
        <p className="text-xs text-muted-foreground" data-testid={id('secret-url-hint')}>
          Changing the URL removes the stored secret — enter it again to keep deliveries signed.
        </p>
      ) : null}
      {secretSet ? (
        <label htmlFor={id('secret-clear')} className="flex items-center gap-2 text-sm max-md:min-h-touch-target">
          <input
            id={id('secret-clear')}
            type="checkbox"
            className="size-6 shrink-0 accent-(--primary)"
            data-testid={id('secret-clear')}
            checked={clearSecret}
            onChange={(event): void => {
              setClearSecret(event.target.checked);
              if (event.target.checked) {
                setSecret('');
              }
            }}
          />
          Remove the stored secret (deliveries become unsigned)
        </label>
      ) : null}
      {surface === 'settings' ? (
        <fieldset className="grid gap-1" data-testid={id('events')}>
          <legend className="mb-1 text-sm font-medium">Send these events</legend>
          {EVENT_SWITCHES.map(({ key, event, label }): ReactElement => (
            <label
              key={key}
              htmlFor={id(`event-${key}`)}
              className="flex items-center gap-2 text-sm max-md:min-h-touch-target"
            >
              <input
                id={id(`event-${key}`)}
                type="checkbox"
                role="switch"
                className="size-6 shrink-0 accent-(--primary)"
                data-testid={id(`event-${key}`)}
                checked={events[key]}
                disabled={settings.isPending}
                onChange={(change): void => {
                  setEvents((prev): WebhookEventsT => ({ ...prev, [key]: change.target.checked }));
                }}
              />
              <span>
                {label} <code className="text-xs text-muted-foreground">{event}</code>
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}
      <p className="text-xs text-muted-foreground">
        One generic JSON POST per event — new chapters, check digests, failures. Bridge it to
        whatever you use; the inbox stays the source of truth.
      </p>
      {update.isError ? <ErrorBanner error={update.error} /> : null}
      {test.isError ? <ErrorBanner error={test.error} /> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          variant="outline"
          size="sm"
          className="max-md:min-h-touch-target"
          disabled={settings.isPending || update.isPending || !dirty}
          data-testid={id('save')}
        >
          <Bell aria-hidden="true" />
          {update.isPending ? 'Saving…' : 'Save webhook'}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="max-md:min-h-touch-target"
          disabled={savedUrl === '' || dirty || test.isPending}
          title={dirty ? 'Save first — the test sends the SAVED config' : undefined}
          data-testid={id('test')}
          onClick={onTestSend}
        >
          <SendHorizonal aria-hidden="true" />
          {test.isPending ? 'Sending…' : 'Send test'}
        </Button>
        {/* D-27: a disabled Send test says why, visibly (not only on hover) */}
        {savedUrl === '' || dirty ? (
          <span className="text-xs text-muted-foreground" data-testid={id('test-reason')}>
            {dirty ? 'Save first — the test sends the saved config.' : 'Save a webhook URL to send a test.'}
          </span>
        ) : null}
      </div>
    </form>
  );
}
