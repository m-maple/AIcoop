import type { OrgOperationView, OrgProposalView } from "@aicoop/shared/api";
import { describe, expect, test } from "vitest";
import { orgProposal } from "../testing/fixtures.ts";
import {
  ACCESS_DESCRIPTIONS,
  ACCESS_LABELS,
  accessMapOf,
  changeTitle,
  claudeToolsFormOff,
  draftOf,
  draftParamNames,
  effectiveParamsText,
  fieldLabel,
  fieldValueText,
  idProblem,
  instructionsProblem,
  isNamedHostGlob,
  isRiskyPermission,
  nameProblem,
  operationOptionText,
  permissionItems,
  permissionItemText,
  proposalApprovalSummary,
  proposalStatusAt,
  splitGlobs,
  toggleClaudeTool,
  valueText,
  weakensField,
} from "./org.ts";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

const OPS: OrgOperationView[] = [
  {
    op: "github.repo.read",
    service: "github",
    path_params: ["repo"],
    access: "read",
    tags: ["reads_external"],
  },
  {
    op: "github.git.push",
    service: "github",
    path_params: ["repo"],
    access: "write",
    tags: ["sends_external"],
  },
  {
    op: "web.read",
    service: "web",
    path_params: [],
    access: "read",
    tags: ["reads_external"],
    host_named: true,
  },
];

describe("D-116 の4：画面で扱う提案の状態", () => {
  test("承認待ちで期限内なら承認待ち", () => {
    const p = orgProposal({ expires_at: "2026-12-02T00:00:00.000Z" });
    expect(proposalStatusAt(p, NOW)).toBe("pending_owner");
  });

  test("拒否側：承認待ちでも期限を過ぎていれば期限切れ。期限が読めなくても期限切れ", () => {
    expect(proposalStatusAt(orgProposal({ expires_at: "2026-11-30T23:59:59.000Z" }), NOW)).toBe(
      "expired",
    );
    expect(proposalStatusAt(orgProposal({ expires_at: "いつか" }), NOW)).toBe("expired");
  });

  test("決まった案は、そのままの状態", () => {
    for (const status of ["applied", "rejected", "stale", "expired"] as const) {
      expect(proposalStatusAt(orgProposal({ status }), NOW)).toBe(status);
    }
  });
});

describe("D-116・D-97：承認の要約は { proposal_id, reason, summary }", () => {
  test("表示する要約のもとが、daemon の summary_sha256 のもとと同じ形", () => {
    const p: OrgProposalView = orgProposal();
    expect(proposalApprovalSummary(p)).toEqual({
      proposal_id: p.id,
      reason: p.reason,
      summary: p.summary,
    });
  });
});

describe("5.15 の3・D-116：要約の読み方", () => {
  test("変更の見出しは、種類と対象", () => {
    expect(
      changeTitle({ type: "hire", target_kind: "member", target: "sales-mailer", fields: [] }),
    ).toBe("採用：社員 sales-mailer");
    expect(
      changeTitle({ type: "group_create", target_kind: "group", target: "growth", fields: [] }),
    ).toBe("部署を作る：部署 growth");
  });

  test("値：なしは「なし」、配列は・でつなぎ、許可の項目は制限と mode を書く", () => {
    expect(valueText(null)).toBe("なし");
    expect(valueText([])).toBe("なし");
    expect(valueText(["a", "b"])).toBe("a・b");
    expect(valueText([{ op: "web.read" }])).toBe("web.read（制限なし）");
    expect(
      permissionItemText({ op: "github.git.push", mode: "hold", params: { repo: ["acme/*"] } }),
    ).toBe("github.git.push（repo: acme/*）・承認が要る");
  });

  test("D-254：操作の読む・書くを渡せば、許可の項目に言葉で添える（知らない操作には添えない）", () => {
    const access = accessMapOf(OPS);
    expect(
      permissionItemText(
        { op: "github.git.push", mode: "hold", params: { repo: ["acme/*"] } },
        access,
      ),
    ).toBe("github.git.push（書く・repo: acme/*）・承認が要る");
    expect(permissionItemText({ op: "web.read" }, access)).toBe("web.read（読む・制限なし）");
    expect(permissionItemText({ op: "x.unknown" }, access)).toBe("x.unknown（制限なし）");
    // Object の持ち物の名前を、読む・書くと取り違えない
    expect(permissionItemText({ op: "constructor" }, access)).toBe("constructor（制限なし）");
  });

  test("D-254 の5：要約の変更の表の上限・許可の前後も、変更の項目の access で読む・書くを添える", () => {
    const access = { "github.pr.merge": "write", "github.repo.read": "read" } as const;
    const allow = [
      { op: "github.repo.read" },
      { op: "github.pr.merge", mode: "hold", params: { repo: ["acme/*"] } },
    ];
    expect(fieldValueText("allow", allow, { access })).toBe(
      "github.repo.read（読む・制限なし）・github.pr.merge（書く・repo: acme/*）・承認が要る",
    );
    expect(valueText(allow, access)).toBe(fieldValueText("allow", allow, { access }));
    // この版の前に残した要約（access なし）は、今までの形のまま
    expect(fieldValueText("allow", allow)).toBe(
      "github.repo.read（制限なし）・github.pr.merge（repo: acme/*）・承認が要る",
    );
  });

  test("D-254：操作を選ぶ欄の選択肢と、選んだ操作の説明は、記号ではなく言葉で読む・書くを出す", () => {
    expect(operationOptionText(OPS[0] as OrgOperationView)).toBe("github.repo.read（読む）");
    expect(operationOptionText(OPS[1] as OrgOperationView)).toBe("github.git.push（書く）");
    expect(ACCESS_DESCRIPTIONS.read).toBe("読む操作：相手のサービスのものを読むだけ");
    expect(ACCESS_DESCRIPTIONS.write).toBe(
      "書く操作：相手のサービスのものを作る・変える・消す・送る",
    );
    expect(ACCESS_LABELS).toEqual({ read: "読む", write: "書く" });
  });

  test("D-96：制限のない許可と外へ送る操作に注意の印（D-200：文に記号は入れない）", () => {
    const base = {
      op: "github.repo.read",
      mode: "allow" as const,
      params: { repo: [["acme/*"]] },
      unrestricted: false,
      tags: ["reads_external" as const],
      source: "role" as const,
    };
    expect(isRiskyPermission(base)).toBe(false);
    expect(isRiskyPermission({ ...base, unrestricted: true, params: {} })).toBe(true);
    expect(isRiskyPermission({ ...base, tags: ["sends_external"] })).toBe(true);
    expect(effectiveParamsText(base)).toBe("repo: acme/*");
    expect(effectiveParamsText({ ...base, unrestricted: true, params: {} })).toContain("制限なし");
  });
});

describe("D-118 の5：フォームの入力の確かめ（拒否側）", () => {
  test("名前は1〜60文字で、制御文字・向きを変える文字・改行を入れられない", () => {
    expect(nameProblem("営業AI")).toBeNull();
    expect(nameProblem(" ")).not.toBeNull();
    expect(nameProblem("あ".repeat(61))).not.toBeNull();
    expect(nameProblem("請求‮exe")).not.toBeNull();
    expect(nameProblem("a\nb")).not.toBeNull();
  });

  test("指示書は8000文字までで、改行とタブはよい。向きを変える文字はだめ", () => {
    expect(instructionsProblem("# やり方\n\t手順")).toBeNull();
    expect(instructionsProblem("a".repeat(8001))).not.toBeNull();
    expect(instructionsProblem("⁦x")).not.toBeNull();
    expect(instructionsProblem("\u0007")).not.toBeNull();
  });

  test("ID の形（6.3・6.5）", () => {
    expect(idProblem("sales-mailer", "member")).toBeNull();
    expect(idProblem("Sales", "member")).not.toBeNull();
    expect(idProblem("../x", "member")).not.toBeNull();
    expect(idProblem("growth", "config")).toBeNull();
    expect(idProblem("-growth", "config")).not.toBeNull();
  });
});

describe("5.15 の7の4・D-118 の2：許可の欄", () => {
  test("glob は改行・カンマで区切る", () => {
    expect(splitGlobs("acme/*\n acme/web , \n")).toEqual(["acme/*", "acme/web"]);
  });

  test("パラメーターを書いたら params、書かなければ制限なし。allow は mode を書かない", () => {
    const { items, problems } = permissionItems(
      [
        { op: "github.repo.read", mode: "allow", params: { repo: "acme/*" } },
        { op: "web.read", mode: "hold", params: {} },
      ],
      OPS,
    );
    expect(problems).toEqual([]);
    expect(items).toEqual([
      { op: "github.repo.read", params: { repo: ["acme/*"] } },
      { op: "web.read", mode: "hold" },
    ]);
  });

  test("拒否側：知らない操作・パスにないパラメーター・github.git.push の hold（E-005）は問題にする", () => {
    const { items, problems } = permissionItems(
      [
        { op: "gmail.send", mode: "allow", params: {} },
        { op: "web.read", mode: "allow", params: { url: "https://*" } },
        { op: "github.git.push", mode: "hold", params: {} },
      ],
      OPS,
    );
    expect(problems).toHaveLength(3);
    expect(problems.join("\n")).toContain("E-005");
    expect(items).toEqual([]);
  });
});

describe("D-227・D-230：送り先のホストを名前で絞る操作（web.send）の許可の欄", () => {
  const SEND: OrgOperationView = {
    op: "web.send",
    service: "web",
    path_params: [],
    access: "write",
    tags: ["sends_external"],
    host_limited: true,
  };
  const ops = [...OPS, SEND];

  test("役職の allow：送り先のホストを書けば params.host になる", () => {
    const { items, problems } = permissionItems(
      [
        {
          op: "web.send",
          mode: "hold",
          params: { host: "forms.example.com\n*.example.org" },
        },
      ],
      ops,
    );
    expect(problems).toEqual([]);
    expect(items).toEqual([
      { op: "web.send", mode: "hold", params: { host: ["forms.example.com", "*.example.org"] } },
    ]);
  });

  test("拒否側：役職の allow で送り先のホストがない・名前で絞っていないものは問題にする", () => {
    for (const host of ["", "*", "*.com", "forms.*.com", "https://forms.example.com", "a b"]) {
      const { items, problems } = permissionItems(
        [{ op: "web.send", mode: "hold", params: { host } }],
        ops,
      );
      expect(problems, host).toHaveLength(1);
      expect(items).toEqual([]);
    }
  });

  test("部署の ceiling：送り先のホストは書かなくてよい（書くなら名前で絞った形だけ）", () => {
    expect(
      permissionItems([{ op: "web.send", mode: "allow", params: {} }], ops, "ceiling"),
    ).toEqual({ items: [{ op: "web.send" }], problems: [] });
    expect(
      permissionItems([{ op: "web.send", mode: "allow", params: { host: "*" } }], ops, "ceiling")
        .problems,
    ).toHaveLength(1);
  });

  test("拒否側：D-227 の3：送り先のホストに IP アドレスの形（1.2.3.4・*.2.3.4・0x7f.0.0.1）は書けない", () => {
    for (const host of ["1.2.3.4", "*.2.3.4", "0x7f.0.0.1", "10.0.0.1"]) {
      const { items, problems } = permissionItems(
        [{ op: "web.send", mode: "hold", params: { host } }],
        ops,
      );
      expect(problems, host).toHaveLength(1);
      expect(items).toEqual([]);
    }
    expect(isNamedHostGlob("forms.example.co.uk")).toBe(true);
  });

  test("D-227 の2・D-230 の2：ほかの操作にも宛先のホスト（host）を書け、YAML の host を落とさない", () => {
    const web = OPS.find((o) => o.op === "web.read") as OrgOperationView;
    expect(draftParamNames(web)).toEqual(["host"]);
    expect(draftParamNames(OPS[0] as OrgOperationView)).toEqual(["repo", "host"]);
    const draft = draftOf({
      op: "web.read",
      params: { host: ["docs.example.com", "*.example.org"] },
    });
    expect(permissionItems([draft], OPS)).toEqual({
      items: [{ op: "web.read", params: { host: ["docs.example.com", "*.example.org"] } }],
      problems: [],
    });
    expect(
      permissionItems(
        [
          {
            op: "github.repo.read",
            mode: "allow",
            params: { repo: "acme/*", host: "api.github.com" },
          },
        ],
        OPS,
      ).items,
    ).toEqual([{ op: "github.repo.read", params: { repo: ["acme/*"], host: ["api.github.com"] } }]);
  });

  test("拒否側：ほかの操作の host も、ホスト名として読めない値（https://・パス・ポート・空白）は問題にする", () => {
    for (const host of [
      "https://docs.example.com/",
      "docs.example.com/x",
      "docs.example.com:8443",
      "a b",
    ]) {
      const { items, problems } = permissionItems(
        [{ op: "web.read", mode: "allow", params: { host } }],
        OPS,
      );
      expect(problems, host).toHaveLength(1);
      expect(items).toEqual([]);
    }
  });

  test("拒否側（D-311・D-315）：web.read（host_named）の宛先は名前の形だけ（*・*.com・途中の *・IP は問題にする）", () => {
    for (const host of ["*", "*.com", "www.*.com", "1.2.3.4", "*.2.3.4", "0x7f.0.0.1"]) {
      for (const where of ["allow", "ceiling"] as const) {
        const { items, problems } = permissionItems(
          [{ op: "web.read", mode: "allow", params: { host } }],
          OPS,
          where,
        );
        expect(problems, `${where} ${host}`).toEqual([
          `web.read の宛先のホストは example.com か *.example.com の形で書いてください（${host}）`,
        ]);
        expect(items).toEqual([]);
      }
    }
    // 書かなければ制限のない許可のまま（必須ではない）
    expect(permissionItems([{ op: "web.read", mode: "allow", params: {} }], OPS)).toEqual({
      items: [{ op: "web.read" }],
      problems: [],
    });
    // ほかの操作（host_named でない）は今までどおり
    expect(
      permissionItems(
        [{ op: "github.repo.read", mode: "allow", params: { repo: "acme/*", host: "*" } }],
        OPS,
      ).problems,
    ).toEqual([]);
  });
});

describe("D-312：許可のパラメーターの host は「宛先のホスト」と出す", () => {
  test("有効な許可・書いた許可の項目", () => {
    expect(
      effectiveParamsText({
        op: "web.read",
        mode: "allow",
        params: { host: [["www.boj.or.jp", "api.gdeltproject.org"]] },
        unrestricted: false,
        tags: ["reads_external", "sends_external"],
        source: "role",
      }),
    ).toBe("宛先のホスト: www.boj.or.jp / api.gdeltproject.org");
    expect(
      permissionItemText({ op: "web.read", params: { host: ["www.boj.or.jp"] } }, accessMapOf(OPS)),
    ).toBe("web.read（読む・宛先のホスト: www.boj.or.jp）");
    // ほかのパラメーターの名前は今までどおり
    expect(
      permissionItemText({ op: "github.repo.read", params: { repo: ["acme/*"], host: ["x.io"] } }),
    ).toBe("github.repo.read（repo: acme/*、宛先のホスト: x.io）");
  });
});

describe("D-182：「必ず部長を通す」の前後の書き方", () => {
  test("項目の名前は「必ず部長を通す」、値はオン・オフ（なければ「なし」）", () => {
    expect(fieldLabel("require_review")).toBe("必ず部長を通す");
    expect(fieldValueText("require_review", true)).toBe("オン");
    expect(fieldValueText("require_review", false)).toBe("オフ");
    expect(fieldValueText("require_review", null)).toBe("なし");
    // ほかの項目は今までどおり
    expect(fieldValueText("intake", true)).toBe("はい");
    expect(fieldValueText("can_request", ["a", "b"])).toBe("a・b");
  });
});

describe("D-260・D-264：役職の頭（endpoint）の前後の書き方", () => {
  test("項目の名前は「頭（モデルの接続先）」、書いていなければ Claude、接続先は ID のまま", () => {
    expect(fieldLabel("endpoint")).toBe("頭（モデルの接続先）");
    expect(fieldValueText("endpoint", undefined)).toBe("Claude");
    expect(fieldValueText("endpoint", null)).toBe("Claude");
    expect(fieldValueText("endpoint", "strata")).toBe("strata");
  });
});

describe("D-244 の4：役職の claude_tools（Claude Code の道具）の前後の書き方", () => {
  test("項目の名前は「Claude Code の道具」、値は外したまとまりの名前（外していなければ「すべて使える」）", () => {
    expect(fieldLabel("claude_tools")).toBe("Claude Code の道具");
    expect(fieldValueText("claude_tools", {})).toBe("すべて使える");
    expect(fieldValueText("claude_tools", { web_search: true })).toBe("すべて使える");
    // まとまりの順（Web 検索が先）に並べる
    expect(fieldValueText("claude_tools", { bash: false, web_search: false })).toBe(
      "外す：Web 検索・コマンドを動かす",
    );
    expect(fieldValueText("claude_tools", null)).toBe("なし");
  });

  test("拒否：知らないまとまり・真偽値でない値は、読みやすく直さず、書いたまま見せる（隠さない）", () => {
    expect(fieldValueText("claude_tools", { nope: false })).toContain("nope");
    expect(fieldValueText("claude_tools", { web_search: "no" })).toContain("web_search");
    expect(fieldValueText("claude_tools", ["web_search"])).toBe("web_search");
  });
});

describe("D-243・D-244 の4：役職 ceo の claude_tools の前後の書き方", () => {
  test("CEO は Web 検索だけなので、「Web 検索を使える／使えない」と書く（{} も「使える」）", () => {
    const ceo = { ceo: true };
    expect(fieldValueText("claude_tools", {}, ceo)).toBe("Web 検索を使える");
    expect(fieldValueText("claude_tools", { web_search: true }, ceo)).toBe("Web 検索を使える");
    expect(fieldValueText("claude_tools", { web_search: false }, ceo)).toBe("Web 検索を使えない");
    // CEO に効かないまとまりは、書いてあっても Web 検索の可否だけを出す
    expect(fieldValueText("claude_tools", { bash: true }, ceo)).toBe("Web 検索を使える");
    expect(fieldValueText("claude_tools", null, ceo)).toBe("なし");
    // ほかの役職は今までどおり
    expect(fieldValueText("claude_tools", {}, { ceo: false })).toBe("すべて使える");
  });

  test("拒否：CEO でも、知らないまとまり・真偽値でない値は書いたまま見せる", () => {
    expect(fieldValueText("claude_tools", { nope: false }, { ceo: true })).toContain("nope");
  });
});

describe("D-184・D-251：守りを弱める向きの項目の変化（表の注意の印）", () => {
  test("「必ず部長を通す」をやめる向きと、外していた Web 検索を付け直す向きに印を付ける", () => {
    expect(weakensField({ key: "require_review", before: true, after: false })).toBe(true);
    expect(
      weakensField({ key: "claude_tools", before: { web_search: false, bash: false }, after: {} }),
    ).toBe(true);
    expect(
      weakensField({
        key: "claude_tools",
        before: { web_search: false },
        after: { bash: false },
      }),
    ).toBe(true);
  });

  test.each<[string, unknown, unknown]>([
    ["Web 検索を外す向き", {}, { web_search: false }],
    [
      "Web 検索は外したまま、ほかを付け直す",
      { web_search: false, bash: false },
      { web_search: false },
    ],
    ["作る役職（前がない）", null, {}],
    ["消す役職（後がない）", { web_search: false }, null],
    ["読めない前（配列）", ["web_search"], {}],
  ])("拒否：%s には印を付けない", (_label, before, after) => {
    expect(weakensField({ key: "claude_tools", before, after })).toBe(false);
  });

  test("拒否：ほかの項目（Web 検索の名前に似たキーを含む）には印を付けない", () => {
    expect(weakensField({ key: "require_review", before: false, after: true })).toBe(false);
    expect(weakensField({ key: "tools", before: { web_search: false }, after: {} })).toBe(false);
  });
});

describe("D-241 の6：read を外すと edit も外す（フォームの道具の欄）", () => {
  test("read を外すと edit も外れる。read を戻しても edit は外れたまま", () => {
    expect(toggleClaudeTool([], "read", false)).toEqual(["read", "edit"]);
    expect(toggleClaudeTool(["read", "edit"], "read", true)).toEqual(["edit"]);
    // まとまりの順に並べる
    expect(toggleClaudeTool(["agent"], "read", false)).toEqual(["read", "edit", "agent"]);
  });

  test("拒否：read が外れているあいだは、edit だけをオンにできない", () => {
    expect(toggleClaudeTool(["read", "edit"], "edit", true)).toEqual(["read", "edit"]);
    // read がオンなら、edit は自由に付け外しできる
    expect(toggleClaudeTool(["edit"], "edit", true)).toEqual([]);
    expect(toggleClaudeTool([], "edit", false)).toEqual(["edit"]);
  });

  test("フォームを開くとき、read: false だけを書いた役職は edit も外れた形にする（W-004）", () => {
    expect(claudeToolsFormOff({ read: false })).toEqual(["read", "edit"]);
    expect(claudeToolsFormOff({ read: false, edit: true })).toEqual(["read", "edit"]);
    expect(claudeToolsFormOff({ web_search: false })).toEqual(["web_search"]);
    expect(claudeToolsFormOff({})).toEqual([]);
    // 古い daemon の応答（claude_tools がない）・読めない値は、全部オンの形で開く
    expect(claudeToolsFormOff(undefined)).toEqual([]);
    expect(claudeToolsFormOff({ nope: false })).toEqual([]);
  });
});
