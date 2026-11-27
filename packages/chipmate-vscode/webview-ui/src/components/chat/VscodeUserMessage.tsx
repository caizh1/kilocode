import { useLanguage } from "../../context/language"
import { AppearanceMessageIdentity } from "./AppearanceMessageIdentity"
import { createMemo, type Component } from "solid-js"
import { UserMessageDisplay } from "@chipmate/chipmate-ui/message-part"
import { selectedMessage, type TextSelection } from "../../../../src/shared/text-selections"
import { TextSelectionAttachments } from "./TextSelectionAttachments"
import type { Message, Part, TextPart } from "../../types/messages"
import { ReviewComments } from "./ReviewComments"

interface VscodeUserMessageProps {
  message: Message
  parts: Part[]
  interrupted?: boolean
  queued?: boolean
  onNavigateSelection?: (selection: TextSelection) => void
  onDelete?: () => void
  onRevert?: () => void
}

export const VscodeUserMessage: Component<VscodeUserMessageProps> = (props) => {
  const text = createMemo(() => props.parts.find((part): part is TextPart => part.type === "text" && !part.synthetic))
  const language = useLanguage()
  const delivery = () => text()?.metadata?.sideChatSource && text()?.metadata?.sideChatDelivery
  const review = createMemo(() => {
    const part = text()
    if (!part) return undefined
    return selectedMessage(part.metadata, part.text)
  })
  const body = createMemo(() => review()?.body)

  return (
    <>
    <AppearanceMessageIdentity role="user" created={props.message.time?.created} />
    <UserMessageDisplay
      message={props.message as unknown as Parameters<typeof UserMessageDisplay>[0]["message"]}
      parts={props.parts as unknown as Parameters<typeof UserMessageDisplay>[0]["parts"]}
      text={body()}
      copyText={review() ? text()?.text : undefined}
      header={
        <>
          {delivery() === "unconfirmed" && <span>{language.t("chat.side.unconfirmed")}</span>}
          {delivery() === "current" && <span>{language.t("chat.side.deliveredCurrent")}</span>}
          {delivery() === "started" && <span>{language.t("chat.side.startedTurn")}</span>}
          <TextSelectionAttachments selections={review()?.selections ?? []} onNavigate={props.onNavigateSelection} />
          {review()?.review && <ReviewComments comments={review()!.review!.data.comments} sessionID={props.message.sessionID} variant="message" />}
        </>
      }
      interrupted={props.interrupted}
      queued={props.queued && !delivery()}
      onDelete={delivery() ? undefined : props.onDelete}
      onRevert={props.onRevert}
    />
    </>
  )
}
