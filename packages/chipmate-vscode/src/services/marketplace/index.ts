import type { LocalImportRegistry } from "./local-import-registry"
import type { SkillWriteVersion } from "@opencode-ai/core/chipmate/skill-write"
import * as vscode from "vscode"
import { randomUUID } from "crypto"
import { MarketplaceApiClient } from "./api"
import { MarketplacePaths } from "./paths"
import { InstallationDetector, type CliSkill } from "./detection"
import { MarketplaceInstaller, type MarketplaceInstallerOptions } from "./installer"
import { mergeMarketplaceSkills } from "./skills"
import { findSkillInstance, listSkillInstances, reconcileSkillInstances } from "./skill-instances"
import { isInternalOfflineBuild } from "../../shared/internal-offline"
import { createSkillArchive } from "./archive"
import type { MarketEvent } from "./analytics"
import { detectMarketplaceRelevance } from "./relevance"
import type {
  MarketplaceItem,
  InstallMarketplaceItemOptions,
  MarketplaceDataResponse,
  MarketplaceRelevanceMetadata,
  InstallResult,
  RemoveResult,
  MarketplaceUploadPayload,
  MarketplaceUser,
  MarketStatus,
  PublicationPatch,
} from "./types"
import { chipmateServerEndpoints } from "../chipmate-server"
import { safeMarketplaceErrorText } from "./errors"
import type { MarketplaceAuthorize } from "./api"

async function fetchStatus(api: MarketplaceApiClient): Promise<{ value?: MarketStatus; error?: string }> {
  return api
    .status()
    .then((value) => ({ value }))
    .catch((err) => ({ error: `服务状态检查失败：${safeMarketplaceErrorText(err)}` }))
}

async function fetchList<T>(
  key: string | undefined,
  load: (key: string) => Promise<T[]>,
  label: string,
): Promise<{ value: T[]; error?: string }> {
  if (!key) return { value: [] as T[] }
  return load(key)
    .then((value) => ({ value }))
    .catch((err) => ({ value: [] as T[], error: `${label}：${safeMarketplaceErrorText(err)}` }))
}

function fetchErrors(...results: Array<{ error?: string } | undefined>): string[] {
  return results.flatMap((result) => (result?.error ? [result.error] : []))
}

export class MarketplaceService {
  private api: MarketplaceApiClient
  private paths: MarketplacePaths
  private detector: InstallationDetector
  private installer: MarketplaceInstaller
  private scans = new Map<string, Promise<MarketplaceRelevanceMetadata>>()

  constructor(root?: string, recovery?: MarketplaceInstallerOptions["recoverLegacy"]) {
    this.paths = new MarketplacePaths(root)
    this.api = new MarketplaceApiClient(marketplaceApiOptions())
    this.detector = new InstallationDetector(this.paths)
    this.installer = new MarketplaceInstaller(this.paths, { recoverLegacy: recovery })
  }

  async recoverSkillTransactions(workspaces: readonly string[], registry?: LocalImportRegistry): Promise<void> {
    await this.installer.recoverSkillTransactions("global", undefined, registry && ((id) => registry.version(id, "global")))
    for (const workspace of new Set(workspaces)) {
      await this.installer.recoverSkillTransactions("project", workspace, registry && ((id) => registry.version(id, "project", workspace)))
    }
  }

  async fetchData(
    workspace?: string,
    skills?: CliSkill[],
    roots: readonly vscode.Uri[] = [],
    apiKey?: string,
    details = true,
  ): Promise<MarketplaceDataResponse> {
    const request = this.api.fetchAll(apiKey)
    const relevance = request.then((result) => this.relevance(result.items, roots))
    const found = listSkillInstances({
      global: this.paths.skillsDir("global"),
      ...(workspace ? { project: this.paths.skillsDir("project", workspace) } : {}),
    })
    const [fetched, instances, matches] = await Promise.all([
      request,
      found,
      relevance,
    ])
    const physical = reconcileSkillInstances(instances.items, skills)
    const metadata = await this.detector.detect(workspace, skills, physical)
    const merged = mergeMarketplaceSkills(fetched.items, skills, metadata, fetched.skillsFetched, undefined, physical)
    const aligned = await this.api.alignedMode()
    const state =
      aligned && details
        ? await Promise.all([
            this.api.capabilities(),
            fetchStatus(this.api),
            fetchList(apiKey, (key) => this.api.installations(key), "获取市场安装记录失败"),
            fetchList(apiKey, (key) => this.api.publications(key), "获取市场发布记录失败"),
            fetchList(apiKey, (key) => this.api.analytics(key), "获取市场分析数据失败"),
          ])
        : []
    const errors = [...fetched.errors, ...instances.errors, ...fetchErrors(state[1], state[2], state[3], state[4])]
    return {
      marketplaceItems: merged.marketplaceItems,
      marketplaceInstalledMetadata: merged.marketplaceInstalledMetadata,
      errors: errors.length > 0 ? errors : undefined,
      marketplaceBaseUrl: this.api.marketplaceBaseUrl(),
      marketplaceSkillsOnly: this.api.isSkillsOnly(),
      marketplaceMode: this.api.marketplaceMode(),
      marketplaceProtocol: aligned ? "aligned-v1" : "legacy",
      marketplaceRelevance: matches,
      ...(state[0] ? { marketplaceCapabilities: state[0] } : {}),
      ...(state[1]?.value ? { marketplaceStatus: state[1].value } : {}),
      ...(aligned && details
        ? {
            marketplaceInstallations: state[2]?.value ?? [],
            marketplacePublications: state[3]?.value ?? [],
            marketplaceAnalytics: state[4]?.value ?? [],
          }
        : {}),
    }
  }

  marketplaceBaseUrl(): string {
    return this.api.marketplaceBaseUrl()
  }

  marketplaceSkillsOnly(): boolean {
    return this.api.isSkillsOnly()
  }

  marketplaceMode(): "skills-only" | "full" {
    return this.api.marketplaceMode()
  }

  serverBaseUrl(): string {
    return this.api.serverBaseUrl()
  }

  setAuthorization(authorization: MarketplaceAuthorize) {
    this.api.setAuthorization(authorization)
  }

  resolveUser(apiKey: string): Promise<MarketplaceUser> {
    return this.api.resolveUser(apiKey)
  }

  searchSkills(input: Parameters<MarketplaceApiClient["searchSkills"]>[0]) {
    return this.api.searchSkills(input)
  }

  starSkill(id: string, apiKey: string): Promise<{ stars?: number }> {
    return this.api.starSkill(id, apiKey)
  }

  async uploadSkill(payload: MarketplaceUploadPayload, apiKey: string, idempotencyKey?: string) {
    if (!(await this.api.alignedMode())) return this.api.uploadSkill(payload, apiKey)
    return this.api.publishArchive(
      createSkillArchive(payload.id, payload.files),
      apiKey,
      idempotencyKey ?? `chipmate-${randomUUID()}`,
    )
  }

  getPublication(id: string, apiKey: string) {
    return this.api.getPublication(id, apiKey)
  }

  skill(id: string) {
    return this.api.skill(id)
  }

  putPublicationPatches(id: string, patches: PublicationPatch[], apiKey: string) {
    return this.api.putPublicationPatches(id, patches, apiKey)
  }

  applyPublicationPatches(id: string, patchIds: string[], apiKey: string) {
    return this.api.applyPublicationPatches(id, patchIds, apiKey)
  }

  private relevance(items: MarketplaceItem[], roots: readonly vscode.Uri[]): Promise<MarketplaceRelevanceMetadata> {
    const key = `${roots.map((root) => root.toString()).join(",")}:${items.map((item) => `${item.type}:${item.id}`).join(",")}`
    const current = this.scans.get(key)
    if (current) return current

    const scan = detectMarketplaceRelevance(items, roots).finally(() => this.scans.delete(key))
    this.scans.set(key, scan)
    return scan
  }

  async install(
    item: MarketplaceItem,
    options: InstallMarketplaceItemOptions,
    workspace?: string,
  ): Promise<InstallResult> {
    const scope = options.target ?? "project"
    const verified = item.type === "skill" && item.revision && item.sha256
    const result = verified
      ? await this.installer.installVerifiedSkill(
          { id: item.id, revision: item.revision!, sha256: item.sha256!, url: item.content },
          scope,
          workspace,
          item.type === "skill" && item.instanceId && item.localSha256
            ? { card: { sha256: item.localSha256, token: item.localWriteToken } }
            : { absent: true },
        )
      : await this.installer.install(item, options, workspace)

    if (result.success && item.type !== "skill") {
      vscode.window.showInformationMessage(`Successfully installed ${item.name}`)
    }

    return result
  }

  isSkillInstalled(id: string, scope: "project" | "global", workspace?: string): Promise<boolean> {
    return this.installer.isSkillInstalled(id, scope, workspace)
  }

  skillInstance(id: string, workspace?: string) {
    return findSkillInstance(
      {
        global: this.paths.skillsDir("global"),
        ...(workspace ? { project: this.paths.skillsDir("project", workspace) } : {}),
      },
      id,
    )
  }

  skillInstances(workspace?: string) {
    return listSkillInstances({
      global: this.paths.skillsDir("global"),
      ...(workspace ? { project: this.paths.skillsDir("project", workspace) } : {}),
    })
  }

  skillWriteSnapshot(id: string, scope: "project" | "global", workspace?: string) {
    return this.installer.skillWriteSnapshot(id, scope, workspace)
  }

  installVerifiedSkill(
    item: { id: string; revision: number; sha256: string; url: string },
    scope: "project" | "global",
    workspace?: string,
    snapshot?: SkillWriteVersion,
  ): Promise<InstallResult> {
    return this.installer.installVerifiedSkill(item, scope, workspace, { snapshot })
  }

  consumeInstallIntent(token: string, apiKey: string) {
    return this.api.consumeInstallIntent(token, apiKey)
  }

  syncInstallation(id: string, state: Parameters<MarketplaceApiClient["syncInstallation"]>[1], apiKey: string) {
    return this.api.syncInstallation(id, state, apiKey)
  }

  events(items: MarketEvent[], apiKey: string) {
    return this.api.events(items, apiKey)
  }

  installations(apiKey: string) {
    return this.api.installations(apiKey)
  }

  publications(apiKey: string) {
    return this.api.publications(apiKey)
  }

  unpublishSkill(id: string, apiKey: string) {
    return this.api.unpublishSkill(id, apiKey)
  }

  undoPublication(runId: string, apiKey: string, idempotencyKey: string) {
    return this.api.undoPublication(runId, apiKey, idempotencyKey)
  }

  analytics(apiKey: string) {
    return this.api.analytics(apiKey)
  }

  subscribe(change: (name: string) => void) {
    return this.api.subscribe(change)
  }

  async remove(
    item: MarketplaceItem,
    scope: "project" | "global",
    workspace?: string,
    location?: string,
  ): Promise<RemoveResult> {
    const result = await this.installer.remove(item, scope, workspace, location)

    if (result.success && item.type !== "skill") {
      vscode.window.showInformationMessage(`Successfully removed ${item.name}`)
    }

    return result
  }

  dispose(): void {
    this.scans.clear()
    this.api.dispose()
  }
}

export type {
  MarketplaceItem,
  AgentMarketplaceItem,
  InstallMarketplaceItemOptions,
  MarketplaceDataResponse,
  InstallResult,
  RemoveResult,
  MarketplaceUploadPayload,
  MarketplaceUser,
  PublicationRun,
  PublicationPatch,
  SkillDetail,
  MarketCapabilities,
  MarketStatus,
  InstallationState,
  AnalyticsSeries,
} from "./types"

export function marketplaceApiOptions() {
  const config = vscode.workspace.getConfiguration("chipmate.v2.marketplace")
  const unified = chipmateServerEndpoints()
  const baseUrl = unified.endpoints?.marketplace ?? ""
  const configuredSkillsOnly = config.get<boolean>("skillsOnly", false)
  const skillsOnly = configuredSkillsOnly || (isInternalOfflineBuild() && Boolean(baseUrl))
  return {
    ...(baseUrl ? { baseUrl } : {}),
    skillsOnly,
    ...(unified.state.source === "invalid"
      ? { disabledReason: unified.state.error ?? "The ChipMate Server address is invalid." }
      : {}),
  }
}
