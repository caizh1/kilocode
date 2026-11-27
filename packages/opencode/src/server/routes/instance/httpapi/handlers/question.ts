import { canAnswerInEditor } from "@/chipmate/editor-ownership" // chipmate_change
import { Question } from "@/question"
import { QuestionID } from "@/question/schema"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import { QuestionNotFoundError } from "../errors"

export const questionHandlers = HttpApiBuilder.group(InstanceHttpApi, "question", (handlers) =>
  Effect.gen(function* () {
    const svc = yield* Question.Service

    const list = Effect.fn("QuestionHttpApi.list")(function* () {
      // chipmate_change start
      const pending = yield* svc.list()
      const checked = yield* Effect.forEach(pending, (item) => canAnswerInEditor(item.sessionID).pipe(Effect.map((allowed) => ({ item, allowed }))))
      return checked.filter((item) => item.allowed).map((item) => item.item)
      // chipmate_change end
    })

    // chipmate_change start
    const checkOwner = Effect.fn(function* (id: string) {
      const request = (yield* svc.list()).find((item) => item.id === id)
      if (request && !(yield* canAnswerInEditor(request.sessionID)))
        return yield* Effect.fail(new QuestionNotFoundError({ requestID: id, message: "请求不属于当前窗口" }))
    })
    // chipmate_change end

    const reply = Effect.fn("QuestionHttpApi.reply")(function* (ctx: {
      params: { requestID: QuestionID }
      payload: Question.Reply
    }) {
      yield* checkOwner(ctx.params.requestID) // chipmate_change
      yield* svc
        .reply({
          requestID: ctx.params.requestID,
          answers: ctx.payload.answers,
        })
        .pipe(
          Effect.catchTag("Question.NotFoundError", (error) =>
            Effect.fail(
              new QuestionNotFoundError({
                requestID: String(error.requestID),
                message: `Question request not found: ${error.requestID}`,
              }),
            ),
          ),
        )
      return true
    })

    const reject = Effect.fn("QuestionHttpApi.reject")(function* (ctx: { params: { requestID: QuestionID } }) {
      yield* checkOwner(ctx.params.requestID) // chipmate_change
      yield* svc.reject(ctx.params.requestID).pipe(
        Effect.catchTag("Question.NotFoundError", (error) =>
          Effect.fail(
            new QuestionNotFoundError({
              requestID: String(error.requestID),
              message: `Question request not found: ${error.requestID}`,
            }),
          ),
        ),
      )
      return true
    })

    return handlers.handle("list", list).handle("reply", reply).handle("reject", reject)
  }),
)
