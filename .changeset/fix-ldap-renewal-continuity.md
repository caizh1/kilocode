---
"@chipmate/chipmate": patch
"@opencode-ai/core": patch
---

修复 LDAP 续期期间共享会话意外中断的问题，及时同步新凭据并支持可取消的有限等待。保留认证服务暂时不可用时尚未消费的刷新令牌，区分本地登录失败与模型服务鉴权失败。
