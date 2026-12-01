import { randomUUID } from "node:crypto"

interface Target {
  postMessage(message: unknown): void
}

const pending = new Map<string, { target: Target; accept: () => void }>()

export function acceptReviewDelivery(target: Target, id: string) {
  const delivery = pending.get(id)
  if (delivery?.target === target) delivery.accept()
}

export function deliverReviewComments(target: Target, sessionId: string, comments: unknown[], autoSend: boolean) {
  const requestId = randomUUID()
  const expires = Date.now() + 5000
  return new Promise<boolean>((resolve) => {
    const finish = (accepted: boolean) => {
      clearTimeout(timer)
      pending.delete(requestId)
      resolve(accepted)
    }
    const timer = setTimeout(() => finish(false), expires - Date.now())
    pending.set(requestId, { target, accept: () => finish(true) })
    target.postMessage({ type: "appendReviewComments", comments, autoSend, sessionId, requestId, expires })
  })
}
