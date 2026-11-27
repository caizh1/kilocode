import * as vscode from "vscode"
import { PREFIX, STORAGE } from "./identity"
import { relocatedPath } from "@opencode-ai/core/chipmate/storage-migration/location"
import path from "node:path"

const ROOT = `${PREFIX}.`
const originals = new WeakMap<vscode.ExtensionContext, vscode.Uri>()
const locations = new Map<string, string>()

export function storedPath(value: string, storage?: vscode.Uri): string {
  const original = storage && locations.get(storage.fsPath)
  if (!original || !storage) return value
  const current = relocatedPath(value, original, storage.fsPath)
  return current !== value ? current : relocatedPath(value, path.dirname(original), path.dirname(storage.fsPath))
}

export function originalStorage(context: vscode.ExtensionContext): vscode.Uri {
  return originals.get(context) ?? context.globalStorageUri
}

function scope(value: string): string {
  return value.startsWith(ROOT) ? value : `${ROOT}${value}`
}

function unScope(value: string): string {
  return value.slice(ROOT.length)
}

function memento(source: vscode.Memento): vscode.Memento {
  return {
    keys: () =>
      source
        .keys()
        .filter((item) => item.startsWith(ROOT))
        .map(unScope),
    get: <T>(value: string, fallback?: T) => {
      const key = scope(value)
      return fallback === undefined ? source.get<T>(key) : source.get(key, fallback)
    },
    update: (value, data) => source.update(scope(value), data),
  }
}

function secrets(source: vscode.SecretStorage): vscode.SecretStorage {
  return {
    get: (value) => source.get(scope(value)),
    store: (value, data) => source.store(scope(value), data),
    delete: (value) => source.delete(scope(value)),
    onDidChange: (listener, self, disposables) =>
      source.onDidChange(
        (event) => {
          if (!event.key.startsWith(ROOT)) return
          listener.call(self, { key: unScope(event.key) })
        },
        undefined,
        disposables,
      ),
  }
}

export function isolate(source: vscode.ExtensionContext, directory = source.globalStorageUri): vscode.ExtensionContext {
  const global = Object.assign(memento(source.globalState), {
    setKeysForSync: (keys: readonly string[]) => source.globalState.setKeysForSync(keys.map(scope)),
  })
  const workspace = memento(source.workspaceState)
  const secret = secrets(source.secrets)
  const root = vscode.Uri.joinPath(directory, STORAGE)
  locations.set(root.fsPath, vscode.Uri.joinPath(source.globalStorageUri, STORAGE).fsPath)
  const local = source.storageUri ? vscode.Uri.joinPath(source.storageUri, STORAGE) : undefined
  const desc = Object.getOwnPropertyDescriptors(source)
  const set = (key: string, value: unknown) => {
    const item = desc[key]
    desc[key] = {
      configurable: item?.configurable ?? false,
      enumerable: item?.enumerable ?? true,
      value,
      writable: item && "writable" in item ? item.writable : false,
    }
  }
  set("globalState", global)
  set("workspaceState", workspace)
  set("secrets", secret)
  set("globalStorageUri", root)
  set("globalStoragePath", root.fsPath)
  set("storageUri", local)
  set("storagePath", local?.fsPath)
  const context = Object.create(Object.getPrototypeOf(source), desc) as vscode.ExtensionContext
  originals.set(context, source.globalStorageUri)
  return context
}
