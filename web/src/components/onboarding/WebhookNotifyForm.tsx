/**
 * WebhookNotifyForm ([salted-pintail-shines] step 3 — Notify): the
 * webhook settings surface — url + optional secret + the test-send
 * action, over the EXISTING endpoints (PUT /api/settings/webhook
 * full-group replacement; POST /api/settings/webhook/test). ONE
 * component, TWO mounts ([tsk-weathered-marsh-generates]): embedded in
 * the welcome flow's step 3, and its PERMANENT Settings home
 * (`?section=webhook` — reachable outside the flow; the flow's step is
 * a subset of the same surface, never a second one). The per-event
 * toggles are deliberately NOT rendered (operator mutes stay
 * API-level); the form PUTs the CURRENT toggles so a save from either
 * mount never resets them.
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

  // Seed the draft from the server snapshot once it lands; the group
  // is absent only against an older server — the form keeps the
  // off-state defaults and never crashes (the OutputDefaults posture).
  useEffect((): void => {
    const server: WebhookSettingsT | undefined = settings.data?.webhook;
    if (server !== undefined && !seeded) {
      setUrl(server.url);
      setSeeded(true);
    }
  }, [settings.data, seeded]);

  const savedUrl: string = settings.data?.webhook?.url ?? '';
  const secretSet: boolean = settings.data?.webhook?.secretSet ?? false;
  const dirty: boolean = seeded && (url !== savedUrl || secret.trim() !== '' || clearSecret);

  const onSave = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const current: WebhookSettingsT | undefined = settings.data?.webhook;
    update.mutate(
      {
        url: url.trim(),
        ...(secret.trim() !== '' ? { secret: secret.trim() } : clearSecret ? { secret: '' } : {}),
        events: current?.events ?? {
          chapterDownloaded: true,
          favoritesDigest: true,
          failureDigest: true,
          chapterNew: true,
          jobFailed: true,
        },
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
          placeholder={secretSet ? 'A secret is stored — type a new one to replace it' : 'HMAC-SHA256 signs every delivery'}
          data-testid={id('secret')}
          value={secret}
          autoComplete="new-password"
          disabled={settings.isPending || clearSecret}
          onChange={(event): void => {
            setSecret(event.target.value);
          }}
        />
      </label>
      {secretSet && url.trim() !== savedUrl && secret.trim() === '' && !clearSecret ? (
        <p className="text-xs text-muted-foreground" data-testid={id('secret-url-hint')}>
          Changing the URL removes the stored secret — enter it again to keep deliveries signed.
        </p>
      ) : null}
      {secretSet ? (
        <label htmlFor={id('secret-clear')} className="flex items-center gap-2 text-sm">
          <input
            id={id('secret-clear')}
            type="checkbox"
            className="size-4 accent-(--primary)"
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
      </div>
    </form>
  );
}
