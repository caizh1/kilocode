import { createContext, useContext, type Accessor } from "solid-js"
import type { EnterpriseState } from "../components/EnterpriseAccount"
import { createDraftStore } from "../utils/draft-store"

export const EnterpriseContext = createContext<Accessor<EnterpriseState>>(() => ({ authenticated: true }))
export const DraftStoreContext = createContext(createDraftStore())

export function useDraftStore() {
  return useContext(DraftStoreContext)
}

export function useEnterprise() {
  return useContext(EnterpriseContext)
}
