/** 只传递用户授权所需信息，不包含设备密钥或会话凭据。 */
export type EnterpriseDeviceAuthorization = {
  url: string
  userCode: string
  browser: "opening" | "requested" | "failed"
}

export type EnterpriseLoginPhase = "checking" | "ready" | "recovering" | "required"
