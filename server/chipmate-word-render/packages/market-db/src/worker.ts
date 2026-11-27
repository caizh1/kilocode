import type { AiOperation } from "./ai-audit.ts"
import type { DiagnosticOperation } from "./diagnostics-repo.ts"
import { parentPort, workerData } from "node:worker_threads"
import type { AdminChange } from "./model.ts"
import type {
  EventInput,
  FavoriteInput,
  IdentityInput,
  InstallIntentInput,
  InstallIntentLookup,
  InstallationInput,
  PublicationInput,
  PublicationLookup,
  PublicationPatchesInput,
  PublicationApplyInput,
  PublicationStart,
  SearchInput,
  SessionInput,
  SessionLookup,
  UnpublishInput,
  UndoPublicationInput,
  ExtensionArtifactInput,
  ExtensionDownloadInput,
  ExtensionFavoriteInput,
  ExtensionPublicationInput,
  ExtensionReviewInput,
  ExtensionSearchInput,
  AccessTokenLookup,
  AuthAuditInput,
  AuthSettingsInput,
  DeviceAuthorizationApproval,
  DeviceAuthorizationInput,
  DeviceAuthorizationPoll,
  ExternalIdentityInput,
  RefreshTokenRotation,
  TokenPairInput,
} from "./model.ts"
import type { DbRequest, DbResponse } from "./protocol.ts"
import { MarketRepo } from "./repo.ts"

const port = parentPort
if (!port) throw new Error("market-db worker requires a parent port")

const data = workerData as { dir: string }
const repo = new MarketRepo(data.dir)

port.on("message", (msg: DbRequest) => {
  const response: DbResponse = { id: msg.id, ok: true }
  try {
    response.value = execute(msg)
  } catch (err) {
    response.ok = false
    response.error = err instanceof Error ? err.message : String(err)
  }
  port.postMessage(response)
  if (msg.op === "close") port.close()
})

function execute(msg: DbRequest): unknown {
  switch (msg.op) {
    case "aiAudit": return repo.aiAudit(msg.payload as AiOperation)
    case "administrators": return repo.administrators()
    case "isAdministrator": return repo.isAdministrator(String(msg.payload))
    case "changeAdministrator": return repo.changeAdministrator(msg.payload as AdminChange)
    case "diagnostics": return repo.diagnostics(msg.payload as DiagnosticOperation)
    case "health":
      return repo.health()
    case "importLegacy":
      return repo.importLegacy(String(msg.payload))
    case "exportLegacy":
      return repo.exportLegacy(String(msg.payload))
    case "search":
      return repo.search((msg.payload ?? {}) as SearchInput)
    case "get":
      return repo.get(String(msg.payload))
    case "version":
      return repo.version()
    case "releases":
      return repo.releases(String(msg.payload))
    case "release": {
      const value = msg.payload as { id: string; revision?: number }
      return repo.release(value.id, value.revision)
    }
    case "categories":
      return repo.categories()
    case "author":
      return repo.author(String(msg.payload))
    case "files": {
      const value = msg.payload as { id: string; revision?: number }
      return repo.files(value.id, value.revision)
    }
    case "file": {
      const value = msg.payload as { id: string; path: string; revision?: number }
      return repo.file(value.id, value.path, value.revision)
    }
    case "skillDownload":
      return repo.skillDownload(String(msg.payload))
    case "identity":
      return repo.identity(msg.payload as IdentityInput)
    case "createSession":
      return repo.createSession(msg.payload as SessionInput)
    case "getSession":
      return repo.getSession(msg.payload as SessionLookup)
    case "deleteSession":
      return repo.deleteSession(String(msg.payload))
    case "touchSessionVerification": {
      const value = msg.payload as { hash: string; verifiedAt: string; isAdmin: boolean }
      return repo.touchSessionVerification(value.hash, value.verifiedAt, value.isAdmin)
    }
    case "authSettings":
      return repo.authSettings()
    case "putAuthSettings":
      return repo.putAuthSettings(msg.payload as AuthSettingsInput)
    case "externalIdentity": {
      const value = msg.payload as { sourceId: string; subject: string }
      return repo.externalIdentity(value.sourceId, value.subject)
    }
    case "putExternalIdentity":
      return repo.putExternalIdentity(msg.payload as ExternalIdentityInput)
    case "identityMappings":
      return repo.identityMappings()
    case "deleteExternalIdentity": {
      const value = msg.payload as { sourceId: string; subject: string }
      return repo.deleteExternalIdentity(value.sourceId, value.subject)
    }
    case "createDeviceAuthorization":
      return repo.createDeviceAuthorization(msg.payload as DeviceAuthorizationInput)
    case "approveDeviceAuthorization":
      return repo.approveDeviceAuthorization(msg.payload as DeviceAuthorizationApproval)
    case "denyDeviceAuthorization": {
      const value = msg.payload as { userCode: string; deniedAt: string }
      return repo.denyDeviceAuthorization(value.userCode, value.deniedAt)
    }
    case "pollDeviceAuthorization":
      return repo.pollDeviceAuthorization(msg.payload as DeviceAuthorizationPoll)
    case "createTokenPair":
      return repo.createTokenPair(msg.payload as TokenPairInput)
    case "accessToken":
      return repo.accessToken(msg.payload as AccessTokenLookup)
    case "revokeAccessToken": {
      const value = msg.payload as { hash: string; now: string }
      return repo.revokeAccessToken(value.hash, value.now)
    }
    case "inspectRefreshToken":
      return repo.inspectRefreshToken(msg.payload as AccessTokenLookup)
    case "rotateRefreshToken":
      return repo.rotateRefreshToken(msg.payload as RefreshTokenRotation)
    case "revokeTokenFamily": {
      const value = msg.payload as { familyId: string; now: string }
      return repo.revokeTokenFamily(value.familyId, value.now)
    }
    case "updateTokenFamilyAuthorization": {
      const value = msg.payload as { familyId: string; isAdmin: boolean }
      return repo.updateTokenFamilyAuthorization(value.familyId, value.isAdmin)
    }
    case "authAudit":
      return repo.authAudit(msg.payload as AuthAuditInput)
    case "favorite":
      return repo.favorite(msg.payload as FavoriteInput)
    case "favorites":
      return repo.favorites(String(msg.payload))
    case "installation":
      return repo.installation(msg.payload as InstallationInput)
    case "installations":
      return repo.installations(String(msg.payload))
    case "createIntent":
      return repo.createIntent(msg.payload as InstallIntentInput)
    case "consumeIntent":
      return repo.consumeIntent(msg.payload as InstallIntentLookup)
    case "publication":
      return repo.publication(msg.payload as PublicationInput)
    case "startPublication":
      return repo.startPublication(msg.payload as PublicationStart)
    case "getPublication":
      return repo.getPublication(msg.payload as PublicationLookup)
    case "publications": {
      const input = msg.payload as { ownerId: string; offset: number; limit: number }
      return repo.publications(input.ownerId, input.offset, input.limit)
    }
    case "putPublicationPatches":
      return repo.putPublicationPatches(msg.payload as PublicationPatchesInput)
    case "applyPublicationPatches":
      return repo.applyPublicationPatches(msg.payload as PublicationApplyInput)
    case "unpublish":
      return repo.unpublish(msg.payload as UnpublishInput)
    case "undoPublication":
      return repo.undoPublication(msg.payload as UndoPublicationInput)
    case "events":
      return repo.events(msg.payload as EventInput[])
    case "aggregate":
      return repo.aggregate()
    case "maintain":
      return repo.maintain(String(msg.payload))
    case "searchExtensions":
      return repo.searchExtensions((msg.payload ?? {}) as ExtensionSearchInput)
    case "getExtension":
      return repo.getExtension(String(msg.payload))
    case "extensionArtifact":
      return repo.extensionArtifact(String(msg.payload))
    case "extensionArtifactBySha":
      return repo.extensionArtifactBySha(String(msg.payload))
    case "extensionArtifacts":
      return repo.extensionArtifacts(String(msg.payload))
    case "extensionUpdateArtifacts":
      return repo.extensionUpdateArtifacts(String(msg.payload))
    case "extensionOwner":
      return repo.extensionOwner(String(msg.payload))
    case "bindExtensionOwner": {
      const value = msg.payload as { id: string; userId: string; stamp: string }
      return repo.bindExtensionOwner(value.id, value.userId, value.stamp)
    }
    case "publishExtension":
      return repo.publishExtension(msg.payload as ExtensionArtifactInput)
    case "touchExtensionSource": {
      const value = msg.payload as { key: string; stamp: string }
      return repo.touchExtensionSource(value.key, value.stamp)
    }
    case "extensionSystemSources":
      return repo.extensionSystemSources()
    case "unlistExtensionSource": {
      const value = msg.payload as { key: string; stamp: string }
      return repo.unlistExtensionSource(value.key, value.stamp)
    }
    case "removeExtensionArtifact": {
      const value = msg.payload as { id: string; userId: string; stamp: string }
      return repo.removeExtensionArtifact(value.id, value.userId, value.stamp)
    }
    case "extensionPublication":
      return repo.extensionPublication(msg.payload as ExtensionPublicationInput)
    case "getExtensionPublication": {
      const value = msg.payload as { id: string; ownerId: string }
      return repo.getExtensionPublication(value.id, value.ownerId)
    }
    case "extensionPublications":
      return repo.extensionPublications(String(msg.payload))
    case "extensionFavorite":
      return repo.extensionFavorite(msg.payload as ExtensionFavoriteInput)
    case "extensionFavorites":
      return repo.extensionFavorites(String(msg.payload))
    case "extensionReviews":
      return repo.extensionReviews(String(msg.payload))
    case "extensionReview":
      return repo.extensionReview(msg.payload as ExtensionReviewInput)
    case "deleteExtensionReview": {
      const value = msg.payload as { userId: string; extensionId: string }
      return repo.deleteExtensionReview(value.userId, value.extensionId)
    }
    case "userExtensionReviews":
      return repo.userExtensionReviews(String(msg.payload))
    case "extensionUploads":
      return repo.extensionUploads(String(msg.payload))
    case "extensionDownload":
      return repo.extensionDownload(msg.payload as ExtensionDownloadInput)
    case "extensionAnalytics":
      return repo.extensionAnalytics()
    case "extensionSources": {
      const value = msg.payload as { artifactId: string; userId: string }
      return repo.extensionSources(value.artifactId, value.userId)
    }
    case "close":
      repo.close()
      return true
  }
}
