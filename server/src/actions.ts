// キャラクターチャットのサーバーアクションを機能別に登録する。
// 生成の起動は signal.ts、仲介への受け渡しは actions-mediator.ts を参照。
import type { ActionsModule } from "@hatch/space-sdk";
import { adminActions } from "./actions-admin";
import { chatActions } from "./actions-chat";
import { characterCreateActions } from "./actions-character-create";
import { groupActions } from "./actions-group";
import { homeActions } from "./actions-home";
import { importActions } from "./actions-import";
import { mediatorActions } from "./actions-mediator";
import { regenActions } from "./actions-regen";
import { novelActions } from "./actions-novel";
import { novelMediatorActions } from "./actions-novel-mediator";
import { promptActions } from "./actions-prompt";
import { reviewActions } from "./actions-review";
import { voiceActions } from "./actions-voice";

export const Actions = {
  ...homeActions,
  ...chatActions,
  ...characterCreateActions,
  ...importActions,
  ...groupActions,
  ...reviewActions,
  ...mediatorActions,
  ...adminActions,
  ...regenActions,
  ...novelActions,
  ...novelMediatorActions,
  ...voiceActions,
  ...promptActions,
} satisfies ActionsModule;
