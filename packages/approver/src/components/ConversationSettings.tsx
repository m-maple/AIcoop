/**
 * 5.8 の11の11・D-231：この相手の設定。会話の相手（1対1 ならその社員、部署の部屋ならその部署の社員）に
 * 効いている設定のファイル（個人・役職・部署・会社の md と、役職・部署・社員の yaml）を並べ、その場で開いて編集する。
 *
 * - 保存は、設定の画面と同じ道（5.14 の4）：設定の全体を確かめ、差分を見て、署名してから書く
 * - 会話だけの設定ではない。変えると、その社員（部署・会社のファイルなら、その全員）のほかの会話と仕事にも効く
 * - PC のブラウザだけ（設定の道は中継から受けない。5.14 の6）。相手の一覧の `config_files` は中継には届かない
 * - 並べるのは、設定の画面で扱えるパスの形（CONFIG_FILE_PATH_PATTERN）のものだけ
 */
import {
  CONFIG_FILE_PATH_PATTERN,
  type DirectoryMemberView,
  type MemberConfigFile,
  type MemberConfigFileKind,
} from "@aicoop/shared/api";
import { useId } from "react";
import { useApp } from "../lib/context.tsx";
import { signPhrase } from "../lib/sign-words.ts";
import {
  ConfigFileEditorPane,
  ConfigFileEditorReview,
  useConfigFileEditor,
} from "./ConfigFileEditor.tsx";
import { Icon } from "./icons.tsx";
import { SafeText } from "./text.tsx";

export interface ConversationConfigFile {
  readonly path: string;
  readonly exists: boolean;
  /** 何のファイルか（日本語） */
  readonly label: string;
}

/** 社員ごとに違いうるもの（個人・役職の md）。ほかは、相手の全員に共通のものとして後ろに並べる */
const PER_MEMBER: ReadonlySet<MemberConfigFileKind> = new Set(["member", "role"]);

const SHARED_LABEL: Record<Exclude<MemberConfigFileKind, "member" | "role">, string> = {
  group: "部署の方針",
  company: "会社の方針",
  roles: "役職の定義（モデル・許可・道具・プラグインなど）",
  groups: "部署の定義（箱・上限・受け手など）",
  members: "社員の定義（部署・役職など）",
};

function labelOf(file: MemberConfigFile, member: DirectoryMemberView): string {
  if (file.kind === "member") return `${member.name}への調整`;
  if (file.kind === "role") return `役職「${member.role_name}」のやり方`;
  return SHARED_LABEL[file.kind];
}

/**
 * 相手の社員に効いている設定のファイルを、開く順に並べる：社員ごとの個人・役職の md、続けて共通のもの。
 * 同じパスは1回だけ。設定の画面で扱えない形のパスは並べない
 */
export function conversationConfigFiles(
  members: readonly DirectoryMemberView[],
): ConversationConfigFile[] {
  const seen = new Set<string>();
  const out: ConversationConfigFile[] = [];
  const add = (file: MemberConfigFile, member: DirectoryMemberView) => {
    if (seen.has(file.path) || !CONFIG_FILE_PATH_PATTERN.test(file.path)) return;
    seen.add(file.path);
    out.push({ path: file.path, exists: file.exists, label: labelOf(file, member) });
  };
  // 古い制御サーバー・中継の一覧には `config_files` がない
  const filesOf = (m: DirectoryMemberView) => m.config_files ?? [];
  for (const m of members) {
    for (const f of filesOf(m)) if (PER_MEMBER.has(f.kind)) add(f, m);
  }
  for (const m of members) {
    for (const f of filesOf(m)) if (!PER_MEMBER.has(f.kind)) add(f, m);
  }
  return out;
}

export function ConversationSettings({
  members,
  onSaved,
}: {
  readonly members: readonly DirectoryMemberView[];
  /** 保存して設定を読み直したあと（相手の一覧を読み直す） */
  readonly onSaved: () => void;
}) {
  const app = useApp();
  const headingId = useId();
  const editor = useConfigFileEditor({
    onSettled: (response) => {
      if (response?.subject_status === "applied") onSaved();
    },
  });
  const files = conversationConfigFiles(members);
  const openPath = editor.editing?.path ?? editor.opening?.path;

  return (
    <section className="chat-settings" aria-labelledby={headingId}>
      <h2 id={headingId}>この相手の設定</h2>
      <p className="muted small">
        この相手に効いている設定のファイルです。この会話だけの設定ではなく、変えると、その社員（部署・会社のファイルなら、その全員）のほかの会話と仕事にも効きます。保存の前に設定の全体を確かめ、差分を見てから、
        {signPhrase(app.passkeyless)}して保存します。次の発言から効きます。
      </p>
      <ul className="chat-settings-files">
        {files.map((f) => {
          const action = f.exists ? "開く" : "作る";
          return (
            <li key={f.path}>
              <div className="chat-settings-file">
                <span className="chat-settings-file-main">
                  <span className="row-title">
                    <SafeText text={f.label} />
                  </span>
                  <span className="row-sub">
                    <span className="mono">{f.path}</span>
                    {!f.exists && "（まだありません）"}
                  </span>
                </span>
                <span className="chat-settings-file-end">
                  <button
                    type="button"
                    className="button-small button-solid"
                    aria-label={`${f.path} を${action}`}
                    aria-current={openPath === f.path ? "true" : undefined}
                    disabled={editor.locked && !editor.saved}
                    onClick={() => (f.exists ? void editor.open(f.path) : editor.startNew(f.path))}
                  >
                    <Icon name="file" size={14} />
                    {action}
                  </button>
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      <ConfigFileEditorPane editor={editor} />
      <ConfigFileEditorReview editor={editor} />
    </section>
  );
}
