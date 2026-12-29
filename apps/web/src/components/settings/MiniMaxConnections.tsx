import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { MiniMaxControlInput, MiniMaxControlResult } from "@t3tools/contracts/providerSetup";
import { useGT } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsSection } from "./settingsLayout";

type Connection = MiniMaxControlResult["providers"][number];
const formats = [
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "google-generative-ai",
];
const field = "w-full rounded-md border bg-background px-2 py-1.5 text-sm";

export function MiniMaxConnections({
  environmentId,
  instanceId,
}: {
  environmentId: EnvironmentId;
  instanceId: ProviderInstanceId;
}) {
  const gt = useGT();
  const command = useAtomCommand(serverEnvironment.miniMaxControl, { reportFailure: false });
  const [data, setData] = useState<MiniMaxControlResult>();
  const [edit, setEdit] = useState<Connection | null>();
  const [confirm, setConfirm] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [url, setUrl] = useState("");
  const run = async (input: Omit<MiniMaxControlInput, "instanceId">) => {
    if (busy) return;
    setBusy(true);
    setError(false);
    const result = await command({ environmentId, input: { instanceId, ...input } });
    setBusy(false);
    if (result._tag !== "Success") {
      setError(true);
      return;
    }
    setData(result.value);
    setEdit(undefined);
    setConfirm(undefined);
  };
  const button = (label: string, onClick: () => void, disabled = false) => (
    <Button type="button" size="xs" variant="outline" disabled={busy || disabled} onClick={onClick}>
      {label}
    </Button>
  );
  const begin = (item: Connection | null) => {
    setEdit(item);
    setUrl(item?.baseUrl ?? "");
    setConfirm(undefined);
  };
  return (
    <SettingsSection title={gt`Custom models and MCP`}>
      <div className="space-y-3 px-4 py-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          {button(
            data ? gt`Refresh` : gt`Manage connections`,
            () => void run({ action: "list" }),
            edit !== undefined,
          )}
          {data && button(gt`Add provider`, () => begin(null), edit !== undefined)}
          {busy && <span role="status">{gt`Loading…`}</span>}
        </div>
        {error ? (
          <p
            className="text-destructive"
            role="alert"
          >{gt`Check the API key, URL and model IDs, then refresh connections.`}</p>
        ) : data?.notice ? (
          <p role="status">{data.notice}</p>
        ) : null}
        {data?.providers.map((p) => (
          <div className="flex flex-wrap items-center gap-2 border-t pt-3" key={p.id}>
            <div className="min-w-40 flex-1 break-all">
              <strong>{p.name}</strong>
              <p className="text-xs text-muted-foreground">
                {p.baseUrl} · {p.format ?? formats[0]}
              </p>
              {p.models.join(", ")}
            </div>
            {!p.readOnly &&
              edit === undefined &&
              (confirm === p.id ? (
                <>
                  {button(gt`Cancel`, () => setConfirm(undefined))}
                  <Button
                    size="xs"
                    variant="destructive"
                    disabled={busy}
                    onClick={() => void run({ action: "remove", id: p.id, revision: p.revision })}
                  >{gt`Confirm removal`}</Button>
                </>
              ) : (
                <>
                  {button(
                    gt`Test connection`,
                    () => void run({ action: "test", id: p.id, revision: p.revision }),
                  )}
                  {button(gt`Edit`, () => begin(p))}
                  {button(gt`Remove`, () => setConfirm(p.id))}
                </>
              ))}
          </div>
        ))}
        {edit !== undefined && (
          <form
            key={edit?.id ?? "new"}
            className="grid gap-3 rounded-md border p-3"
            onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              const value = (key: string) => String(form.get(key) ?? "").trim();
              void run({
                action: "save",
                id: edit?.id,
                revision: edit?.revision,
                name: value("name"),
                baseUrl: url.trim(),
                format: value("format"),
                models: value("models").split(/[\n,]/u),
                apiKey: value("key") || undefined,
              });
            }}
          >
            <label>
              {gt`Name`}
              <input className={field} name="name" required defaultValue={edit?.name} />
            </label>
            <label>
              {gt`Base URL`}
              <input
                className={field}
                required
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
            <label>
              {gt`API format`}
              <select className={field} name="format" defaultValue={edit?.format ?? formats[0]}>
                {formats.map((f) => (
                  <option key={f}>{f}</option>
                ))}
              </select>
            </label>
            <label>
              {gt`API key`}
              <input
                className={field}
                type="password"
                name="key"
                autoComplete="new-password"
                required={!edit?.hasKey || edit.baseUrl !== url.trim()}
                placeholder={
                  edit?.hasKey && edit.baseUrl === url.trim()
                    ? gt`Leave blank to keep the current key`
                    : ""
                }
              />
            </label>
            <label>
              {gt`Model IDs, one per line`}
              <textarea
                className={field}
                name="models"
                required
                defaultValue={edit?.models.join("\n")}
              />
            </label>
            <div className="flex gap-2">
              <Button type="submit" disabled={busy} size="xs">{gt`Save`}</Button>
              {button(gt`Cancel`, () => setEdit(undefined))}
            </div>
          </form>
        )}
        {data && (
          <div className="space-y-2 border-t pt-3">
            <strong>{gt`MCP servers`}</strong>
            {!data.servers.length && (
              <p className="text-muted-foreground">{gt`No servers configured`}</p>
            )}
            {data.servers.map((s) => (
              <div className="flex flex-wrap items-center gap-2" key={s.name}>
                <div className="min-w-40 flex-1 break-all">
                  {s.name} · {s.status}
                  <p className="text-xs text-muted-foreground">{s.error ?? s.tools.join(", ")}</p>
                </div>
                {s.editable && edit === undefined && (
                  <>
                    {button(
                      gt`Test connection`,
                      () => void run({ action: "testMcp", id: s.name }),
                      !s.enabled,
                    )}
                    {button(
                      s.enabled ? gt`Disable` : gt`Enable`,
                      () => void run({ action: "toggleMcp", id: s.name, enabled: !s.enabled }),
                    )}
                  </>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </SettingsSection>
  );
}
