/**
 * 組織の画面のオーナーのフォームのうち、部長とトリガー（5.15 の7、D-126〜D-129・D-134）。
 *
 * - 部長：雇う（役員室・役職 manager・担当の部署）、名前・担当・指示書を変える。担当を変える・解雇すると、
 *   レビュー待ちが回し直される（D-129）
 * - トリガー：作る・変える（種類は変えられない）。cron は `GET /org/cron` で次の3回の時刻を出す。
 *   github はイベントと使える変数を出し、外の人が書いた文章（*）は背景にだけ入れられると書く
 */
import {
  CRON_PRESETS,
  type OrgChange,
  type OrgCronPreviewResponse,
  type OrgGithubEvent,
  type OrgMemberView,
  type OrgTriggerTask,
  type OrgTriggerView,
} from "@aicoop/shared/api";
import { useEffect, useState } from "react";
import { Icon } from "../components/icons.tsx";
import { SafeText } from "../components/text.tsx";
import {
  commonVariables,
  idProblem,
  instructionsProblem,
  nameProblem,
  TRIGGER_TYPE_LABELS,
  threadProblem,
} from "../lib/org.ts";
import { FormShell, type OrgFormProps } from "./OrgForms.tsx";

/** 部長が担当にできる部署（守られていない部署） */
function managedChoices(props: OrgFormProps) {
  return props.org.groups.filter((g) => !g.protected);
}

export function ManagerHireForm(props: OrgFormProps) {
  const { org, busy, onSubmit, onCancel } = props;
  const groups = managedChoices(props);
  const free = groups.find((g) => g.manager === null);
  const [member, setMember] = useState("");
  const [name, setName] = useState("");
  const [manages, setManages] = useState(free?.id ?? groups[0]?.id ?? "");
  const [instructions, setInstructions] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const submit = () => {
    const taken = org.groups.find((g) => g.id === manages)?.manager;
    const p = [
      idProblem(member, "member"),
      org.members.some((m) => m.id === member) ? "その ID の社員はもういます" : null,
      nameProblem(name),
      manages === "" ? "担当の部署を選んでください（先に部署を作ってください）" : null,
      taken !== null && taken !== undefined
        ? `その部署には部長（${taken}）がいます。1つの部署の部長は1人です`
        : null,
      instructions === "" ? null : instructionsProblem(instructions),
    ].filter((x): x is string => x !== null);
    setProblems(p);
    if (p.length > 0) return;
    onSubmit({
      type: "hire",
      member,
      name: name.trim(),
      group: "executives",
      role: "manager",
      manages,
      ...(instructions.trim() !== "" ? { instructions } : {}),
    });
  };
  return (
    <FormShell
      title="部長を雇う"
      busy={busy}
      submitLabel="部長の採用の変更を作る"
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      <label>
        部長の ID（英小文字・数字・ハイフン。前にいた社員の ID は使えません）
        <input value={member} onChange={(e) => setMember(e.target.value)} spellCheck={false} />
      </label>
      <label>
        名前（60文字まで）
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        担当の部署
        <select value={manages} onChange={(e) => setManages(e.target.value)}>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}（{g.id}）{g.manager !== null ? `：部長 ${g.manager} がいます` : ""}
            </option>
          ))}
        </select>
      </label>
      <label>
        指示書（任意。8000文字まで。prompts/members/&lt;ID&gt;.md に書きます）
        <textarea rows={4} value={instructions} onChange={(e) => setInstructions(e.target.value)} />
      </label>
      <p className="muted small">
        部長は役員室（executives）で、役職 manager
        として動きます。担当の部署の保留・一時権限の申請・依頼票を、 あなたより先にレビューします。
      </p>
    </FormShell>
  );
}

export function ManagerUpdateForm(props: OrgFormProps & { readonly member: OrgMemberView }) {
  const { member: m, busy, onSubmit, onCancel } = props;
  const groups = managedChoices(props);
  const [name, setName] = useState(m.name);
  const [manages, setManages] = useState(m.manages ?? "");
  const [instr, setInstr] = useState<"keep" | "write" | "delete">("keep");
  const [instructions, setInstructions] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const submit = () => {
    const p = [
      nameProblem(name),
      instr === "write" ? instructionsProblem(instructions) : null,
      instr === "write" && instructions.trim() === "" ? "指示書を書いてください" : null,
    ].filter((x): x is string => x !== null);
    const change: OrgChange = {
      type: "update",
      member: m.id,
      ...(name.trim() !== m.name ? { name: name.trim() } : {}),
      ...(manages !== (m.manages ?? "") ? { manages } : {}),
      ...(instr === "write" ? { instructions } : instr === "delete" ? { instructions: null } : {}),
    };
    if (p.length === 0 && Object.keys(change).length <= 2) p.push("変えるところがありません");
    setProblems(p);
    if (p.length > 0) return;
    onSubmit(change);
  };
  return (
    <FormShell
      title={`部長「${m.name}」を変える`}
      busy={busy}
      submitLabel="変更を作る"
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      <label>
        名前
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        担当の部署
        <select value={manages} onChange={(e) => setManages(e.target.value)}>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}（{g.id}）
              {g.manager !== null && g.manager !== m.id ? `：部長 ${g.manager} がいます` : ""}
            </option>
          ))}
        </select>
      </label>
      <fieldset>
        <legend>指示書（prompts/members/{m.id}.md）</legend>
        <label className="check">
          <input type="radio" checked={instr === "keep"} onChange={() => setInstr("keep")} />
          変えない
        </label>
        <label className="check">
          <input type="radio" checked={instr === "write"} onChange={() => setInstr("write")} />
          書き換える（全文を書きます）
        </label>
        {m.has_instructions && (
          <label className="check">
            <input type="radio" checked={instr === "delete"} onChange={() => setInstr("delete")} />
            消す
          </label>
        )}
        {instr === "write" && (
          <label>
            指示書（8000文字まで）
            <textarea
              rows={4}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
            />
          </label>
        )}
      </fieldset>
      <p className="muted small">
        担当を変えると、前の部署で部長のレビューを待っていた保留・申請・依頼票は、その部署の新しい部長へ回ります。
        部長がいなければ、保留と申請はあなたの判断待ちに、依頼票は部署の受け手に回ります（受け手もいなければ却下して依頼元に知らせます）。
      </p>
    </FormShell>
  );
}

// ---- トリガー ----

type TriggerType = "cron" | "github" | "on_hold_resolved";

/** cron の次の3回の時刻（`GET /org/cron`）を出す。打つたびに少し待ってから読む */
function CronPreview({
  schedule,
  preview,
}: {
  readonly schedule: string;
  readonly preview: (schedule: string) => Promise<OrgCronPreviewResponse>;
}) {
  const [result, setResult] = useState<OrgCronPreviewResponse | "error" | null>(null);
  useEffect(() => {
    if (schedule.trim() === "") {
      setResult(null);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      preview(schedule).then(
        (r) => {
          if (live) setResult(r);
        },
        () => {
          if (live) setResult("error");
        },
      );
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [schedule, preview]);
  if (result === null) return null;
  if (result === "error") {
    return <p className="muted small">次に動く時刻を読めませんでした。</p>;
  }
  if (!result.ok) {
    return (
      <p className="small" role="status">
        <Icon name="alert" className="notice-icon" />
        この式は読めません：
        <SafeText text={result.error} />
      </p>
    );
  }
  return (
    <div className="small" role="status" aria-label="次に動く時刻">
      次に動く時刻（{result.timezone}）：
      <ul>
        {result.next_runs.map((t) => (
          <li key={t}>{new Date(t).toLocaleString("ja-JP", { timeZone: result.timezone })}</li>
        ))}
      </ul>
    </div>
  );
}

export function TriggerForm(
  props: OrgFormProps & {
    readonly trigger: OrgTriggerView | null;
    readonly cronPreview: (schedule: string) => Promise<OrgCronPreviewResponse>;
  },
) {
  const { org, trigger: t, busy, onSubmit, onCancel, cronPreview } = props;
  const ais = org.members.filter((m) => m.kind === "ai");
  const [id, setId] = useState("");
  const [type, setType] = useState<TriggerType>(
    t === null ? "cron" : ((t.type as TriggerType) ?? "cron"),
  );
  /** はじめに選ぶ社員：部員（CEO・部長でない社員）の先頭 */
  const first = ais.find((m) => m.role !== "ceo" && m.role !== "manager") ?? ais[0];
  const [member, setMember] = useState(t?.member ?? first?.id ?? "");
  const [enabled, setEnabled] = useState(t?.enabled ?? true);
  const [schedule, setSchedule] = useState(t?.schedule ?? CRON_PRESETS[0]?.schedule ?? "");
  const [events, setEvents] = useState<string[]>([...(t?.events ?? [])]);
  const [repository, setRepository] = useState(t?.filter?.repository ?? "");
  const [label, setLabel] = useState(t?.filter?.label ?? "");
  const [branch, setBranch] = useState(t?.filter?.branch ?? "");
  const [thread, setThread] = useState(t?.thread ?? "");
  const [purpose, setPurpose] = useState(t?.task?.purpose ?? "");
  const [context, setContext] = useState(t?.task?.context ?? "");
  const [doneWhen, setDoneWhen] = useState(t?.task?.done_when ?? "");
  const [replyAs, setReplyAs] = useState<"file" | "task">(t?.task?.reply_as ?? "file");
  const [timeout, setTimeoutMinutes] = useState(
    t?.timeout_minutes === undefined ? "" : String(t.timeout_minutes),
  );
  const [problems, setProblems] = useState<string[]>([]);
  const vars = commonVariables(events, org.catalog.github_events);
  const hasTask = type !== "on_hold_resolved";

  const submit = () => {
    const p: string[] = [];
    if (t === null) {
      const idp = idProblem(id, "config");
      if (idp !== null) p.push(idp);
      else if (org.triggers.some((x) => x.id === id)) p.push("その ID のトリガーはもうあります");
    }
    if (member === "") p.push("社員を選んでください");
    if (type === "cron" && schedule.trim() === "") p.push("時刻（cron 式）を入れてください");
    if (type === "github" && events.length === 0) p.push("イベントを1つ以上選んでください");
    if (hasTask) {
      if (purpose.trim() === "") p.push("目的を入れてください");
      if (doneWhen.trim() === "") p.push("完了の条件を入れてください");
      for (const text of [purpose, context, doneWhen]) {
        const ip = instructionsProblem(text);
        if (ip !== null) p.push(ip);
      }
      if (thread !== "") {
        const tp = threadProblem(thread);
        if (tp !== null) p.push(tp);
      }
    }
    const minutes = timeout.trim() === "" ? undefined : Number(timeout);
    if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1 || minutes > 55)) {
      p.push("時間制限は1〜55分にしてください（空なら会社の既定）");
    }
    setProblems([...new Set(p)]);
    if (p.length > 0) return;
    const task: OrgTriggerTask = {
      purpose,
      ...(context !== "" ? { context } : {}),
      done_when: doneWhen,
      ...(replyAs === "task" ? { reply_as: "task" as const } : {}),
    };
    const filter = {
      ...(repository.trim() !== "" ? { repository: repository.trim() } : {}),
      ...(label.trim() !== "" ? { label: label.trim() } : {}),
      ...(branch.trim() !== "" ? { branch: branch.trim() } : {}),
    };
    if (t === null) {
      onSubmit({
        type: "trigger_create",
        trigger: id,
        trigger_type: type,
        member,
        ...(enabled ? {} : { enabled: false }),
        ...(minutes !== undefined ? { timeout_minutes: minutes } : {}),
        ...(type === "cron" ? { schedule: schedule.trim() } : {}),
        ...(type === "github"
          ? {
              events: events as OrgGithubEvent[],
              ...(Object.keys(filter).length > 0 ? { filter } : {}),
            }
          : {}),
        ...(hasTask ? { task, ...(thread !== "" ? { thread } : {}) } : {}),
      });
      return;
    }
    const before = t.task;
    const taskChanged =
      hasTask &&
      (before === undefined ||
        before.purpose !== task.purpose ||
        (before.context ?? "") !== (task.context ?? "") ||
        before.done_when !== task.done_when ||
        (before.reply_as ?? "file") !== (task.reply_as ?? "file"));
    const filterBefore = JSON.stringify(t.filter ?? {});
    const change = {
      type: "trigger_update" as const,
      trigger: t.id,
      ...(member !== t.member ? { member } : {}),
      ...(enabled !== t.enabled ? { enabled } : {}),
      ...(minutes !== t.timeout_minutes ? { timeout_minutes: minutes ?? null } : {}),
      ...(type === "cron" && schedule.trim() !== t.schedule ? { schedule: schedule.trim() } : {}),
      ...(type === "github" && events.join(",") !== (t.events ?? []).join(",")
        ? { events: events as OrgGithubEvent[] }
        : {}),
      ...(type === "github" && JSON.stringify(filter) !== filterBefore
        ? { filter: Object.keys(filter).length > 0 ? filter : null }
        : {}),
      ...(hasTask && thread !== (t.thread ?? "") ? { thread: thread === "" ? null : thread } : {}),
      ...(taskChanged ? { task } : {}),
    };
    if (Object.keys(change).length <= 2) {
      setProblems(["変えるところがありません"]);
      return;
    }
    onSubmit(change);
  };

  return (
    <FormShell
      title={t === null ? "トリガーを作る" : `トリガー「${t.id}」を変える`}
      busy={busy}
      submitLabel={t === null ? "トリガーを作る変更を作る" : "変更を作る"}
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      {t === null && (
        <>
          <label>
            トリガーの ID（英小文字・数字・ハイフン）
            <input value={id} onChange={(e) => setId(e.target.value)} spellCheck={false} />
          </label>
          <label>
            種類
            <select value={type} onChange={(e) => setType(e.target.value as TriggerType)}>
              {(["cron", "github", "on_hold_resolved"] as const).map((x) => (
                <option key={x} value={x}>
                  {TRIGGER_TYPE_LABELS[x]}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {t !== null && (
        <p className="muted small">
          種類：{TRIGGER_TYPE_LABELS[t.type] ?? t.type}
          （種類は変えられません。消して作り直してください）
        </p>
      )}
      <label>
        仕事をする社員
        <select value={member} onChange={(e) => setMember(e.target.value)}>
          {ais.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}（{m.id}）
            </option>
          ))}
        </select>
      </label>
      <label className="check">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        有効にする（外すと、止めておきます）
      </label>
      {type === "cron" && (
        <>
          <label>
            よく使う形
            <select
              value={CRON_PRESETS.some((x) => x.schedule === schedule) ? schedule : ""}
              onChange={(e) => {
                if (e.target.value !== "") setSchedule(e.target.value);
              }}
            >
              <option value="">（自分で書く）</option>
              {CRON_PRESETS.map((x) => (
                <option key={x.schedule} value={x.schedule}>
                  {x.label}（{x.schedule}）
                </option>
              ))}
            </select>
          </label>
          <label>
            時刻（cron 式。分 時 日 月 曜日の5項目。時刻は {org.catalog.timezone}）
            <input
              value={schedule}
              onChange={(e) => setSchedule(e.target.value)}
              spellCheck={false}
            />
          </label>
          <CronPreview schedule={schedule} preview={cronPreview} />
        </>
      )}
      {type === "github" && (
        <>
          {!org.catalog.relay_configured && (
            <p className="notice notice-warn">
              <Icon name="alert" className="notice-icon" />
              中継（aicoop.yaml の relay.url）がないので、GitHub のトリガーは動きません。
            </p>
          )}
          <fieldset>
            <legend>イベント</legend>
            {org.catalog.github_events.map((ev) => (
              <label key={ev.event} className="check">
                <input
                  type="checkbox"
                  checked={events.includes(ev.event)}
                  onChange={(e) =>
                    setEvents(
                      e.target.checked
                        ? [...events, ev.event]
                        : events.filter((x) => x !== ev.event),
                    )
                  }
                />
                <code>{ev.event}</code>
              </label>
            ))}
          </fieldset>
          <label>
            リポジトリ（任意。owner/name）
            <input
              value={repository}
              onChange={(e) => setRepository(e.target.value)}
              spellCheck={false}
            />
          </label>
          <label>
            ラベル（任意）
            <input value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <label>
            ブランチ（任意）
            <input value={branch} onChange={(e) => setBranch(e.target.value)} spellCheck={false} />
          </label>
          {vars.length > 0 && (
            <fieldset className="small">
              <legend>使える変数</legend>
              <p className="muted">
                <code>{"{{名前}}"}</code> で書きます。＊
                は外の人が書いた文章で、背景にだけ書けます（目的・完了の条件・スレッドには書けません）。
              </p>
              <ul>
                {vars.map((v) => (
                  <li key={v.name}>
                    <code>{`{{${v.name}}}`}</code>
                    {v.external && "＊"}
                  </li>
                ))}
              </ul>
            </fieldset>
          )}
        </>
      )}
      {hasTask ? (
        <>
          <label>
            スレッド（任意。同じ名前なら前回の会話の続きから始めます）
            <input value={thread} onChange={(e) => setThread(e.target.value)} spellCheck={false} />
          </label>
          <label>
            目的
            <textarea rows={2} value={purpose} onChange={(e) => setPurpose(e.target.value)} />
          </label>
          <label>
            背景（任意）
            <textarea rows={3} value={context} onChange={(e) => setContext(e.target.value)} />
          </label>
          <label>
            完了の条件
            <textarea rows={2} value={doneWhen} onChange={(e) => setDoneWhen(e.target.value)} />
          </label>
          <label>
            依頼票のときの返し方
            <select
              value={replyAs}
              onChange={(e) => setReplyAs(e.target.value === "task" ? "task" : "file")}
            >
              <option value="file">ファイル（file）</option>
              <option value="task">タスク（task）</option>
            </select>
          </label>
        </>
      ) : (
        <p className="muted small">
          保留の結果が出たとき、その社員に「結果を確かめて作業を続ける」タスクを、保留を出したときのスレッドで作ります（目的は決まった文です）。
        </p>
      )}
      <label>
        時間制限（任意。1〜55分。空なら会社の既定）
        <input
          value={timeout}
          onChange={(e) => setTimeoutMinutes(e.target.value)}
          inputMode="numeric"
        />
      </label>
    </FormShell>
  );
}
