import { Button } from "@chipmate/chipmate-ui/button"
import { Card } from "@chipmate/chipmate-ui/card"
import { Dialog } from "@chipmate/chipmate-ui/dialog"
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import type { IndexStorageAction, IndexStorageCatalog, IndexStorageRow } from "../../../../src/shared/index-storage"
import { useLanguage } from "../../context/language"
import { useVSCode } from "../../context/vscode"
import "./index-storage.css"

const transferring = (row: IndexStorageRow) => row.phase === "copying" || row.phase === "verifying"
const available = (row: IndexStorageRow) => !transferring(row) && row.phase !== "release" && row.phase !== "paused"
const units = (bytes: number) =>
  bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MiB` : `${(bytes / 1024 ** 3).toFixed(2)} GiB`

export default function IndexStorageDialog() {
  const vscode = useVSCode()
  const language = useLanguage()
  const t = (key: string, params?: Record<string, string | number>) =>
    language.t(`settings.indexStorage.${key}`, params)
  const [data, setData] = createSignal<IndexStorageCatalog>()
  const [selected, setSelected] = createSignal<string[]>([])
  const [pending, setPending] = createSignal(false)
  const [error, setError] = createSignal<string>()
  let request: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let active = true

  const selectedRows = createMemo(() =>
    (data()?.projects ?? []).filter((row) => available(row) && selected().includes(row.workspace)),
  )
  const load = () => {
    if (!active || request) return
    request = crypto.randomUUID()
    vscode.postMessage({ type: "indexStorage.list", id: request })
  }
  const run = (action: IndexStorageAction, projects: IndexStorageRow[]) => {
    if (pending() || !projects.length) return
    if (timer) clearTimeout(timer)
    request = crypto.randomUUID()
    setPending(true)
    setError(undefined)
    vscode.postMessage({ type: "indexStorage.action", id: request, action, projects })
  }

  const unsubscribe = vscode.onMessage((message) => {
    if (message.type !== "indexStorage.response" || message.id !== request) return
    request = undefined
    setPending(false)
    if (message.data) {
      setData(message.data)
      setError(message.error)
      setSelected((items) =>
        items.filter((item) => message.data!.projects.some((row) => row.workspace === item && available(row))),
      )
    } else setError(message.error)
    if (timer) clearTimeout(timer)
    timer = setTimeout(load, 2_000)
  })

  onMount(load)
  onCleanup(() => {
    active = false
    if (timer) clearTimeout(timer)
    unsubscribe()
  })

  return (
    <Dialog title={t("title")} fit>
      <div class="index-storage" aria-busy={pending()}>
        <div class="index-storage-actions">
          <Button size="small" variant="secondary" disabled={pending()} onClick={load}>
            {t("refresh")}
          </Button>
          <Button
            size="small"
            variant="secondary"
            disabled={pending() || !selectedRows().length}
            onClick={() => run("delete", selectedRows())}
          >
            {t("deleteSelected", { count: selectedRows().length })}
          </Button>
        </div>
        <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
        <Show
          when={data()}
          fallback={
            <Show when={!error()}>
              <p role="status">{t("loading")}</p>
            </Show>
          }
        >
          {(current) => (
            <>
              <Show when={current().projects.length} fallback={<p>{t("empty")}</p>}>
                <For each={current().projects}>
                  {(row) => (
                    <Card>
                      <div class="index-storage-row">
                        <label class="index-storage-label">
                          <input
                            type="checkbox"
                            disabled={pending() || !available(row)}
                            checked={selected().includes(row.workspace)}
                            onChange={(event) =>
                              setSelected((items) =>
                                event.currentTarget.checked
                                  ? [...items, row.workspace]
                                  : items.filter((item) => item !== row.workspace),
                              )
                            }
                          />
                          <strong>{row.workspace}</strong>
                        </label>
                        <span>{row.root}</span>
                        <Show when={row.vectorDirectory}>
                          <span>{t("externalVectors", { path: row.vectorDirectory! })}</span>
                        </Show>
                        <Show when={row.remoteVectors}>
                          <span>{t("remoteVectors")}</span>
                        </Show>
                        <span>
                          {t(`phase.${row.phase}`)} ·{" "}
                          {t("sizes", { code: units(row.code), documents: units(row.documents) })}
                        </span>
                        <span>
                          {t("used", {
                            date: Intl.DateTimeFormat(language.locale(), {
                              dateStyle: "short",
                              timeStyle: "short",
                            }).format(row.used),
                          })}
                        </span>
                        <Show when={row.message}>
                          <span>{row.message}</span>
                        </Show>
                        <Show when={transferring(row)}>
                          <progress
                            aria-label={t("progress")}
                            value={row.total ? row.copied : undefined}
                            max={row.total || 1}
                          />
                        </Show>
                        <Show when={row.released > 0 && row.releasedFrom}>
                          <span>{t("released", { size: units(row.released), source: row.releasedFrom! })}</span>
                        </Show>
                        <Show when={row.availableChange !== undefined}>
                          <span>
                            {t("volumeChange", {
                              size: `${row.availableChange! >= 0 ? "+" : "−"}${units(Math.abs(row.availableChange!))}`,
                            })}
                          </span>
                        </Show>
                        <Show when={row.crossVolume === false && row.released > 0}>
                          <span>{t("sameVolume")}</span>
                        </Show>
                        <div class="index-storage-actions">
                          <Show when={transferring(row)}>
                            <Button
                              size="small"
                              variant="secondary"
                              disabled={pending()}
                              onClick={() => run("cancel", [row])}
                            >
                              {t("cancel")}
                            </Button>
                          </Show>
                          <Show when={["blocked", "cancelled", "waiting", "legacy", "release"].includes(row.phase)}>
                            <Button
                              size="small"
                              variant="secondary"
                              disabled={pending()}
                              onClick={() => run("retry", [row])}
                            >
                              {row.phase === "legacy" ? t("move") : t("retry")}
                            </Button>
                          </Show>
                          <Show when={available(row) && row.phase !== "waiting"}>
                            <Show when={row.custom}>
                              <Button
                                size="small"
                                variant="secondary"
                                disabled={pending()}
                                onClick={() => run("project", [row])}
                              >
                                {t("move")}
                              </Button>
                            </Show>
                            <Button
                              size="small"
                              variant="secondary"
                              disabled={pending()}
                              onClick={() => run("location", [row])}
                            >
                              {t("location")}
                            </Button>
                            <Button
                              size="small"
                              variant="secondary"
                              disabled={pending()}
                              onClick={() => run("delete", [row])}
                            >
                              {t("delete")}
                            </Button>
                          </Show>
                          <Show when={row.pendingDeletion}>
                            <Button
                              size="small"
                              variant="secondary"
                              disabled={pending()}
                              onClick={() => run("delete", [row])}
                            >
                              {t("retryDelete")}
                            </Button>
                          </Show>
                          <Show when={row.phase === "paused" && !row.pendingDeletion}>
                            <Button
                              size="small"
                              variant="secondary"
                              disabled={pending()}
                              onClick={() => run("enable", [row])}
                            >
                              {t("enable")}
                            </Button>
                          </Show>
                        </div>
                      </div>
                    </Card>
                  )}
                </For>
              </Show>
              <Show when={current().backup}>
                {(backup) => (
                  <p>
                    {t("backup", { size: units(backup().bytes) })} · {backup().directory}
                  </p>
                )}
              </Show>
            </>
          )}
        </Show>
      </div>
    </Dialog>
  )
}
