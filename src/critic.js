/**
 * 评估环 VLM provider（E1）。
 * scripted：按序返回预设评分——测试注入；
 * mock：确定性规则打分（不真看图，无密钥演示闭环收敛编排）；
 * openai：任意 OpenAI 兼容 vision 端点（Chat Completions, image_url base64, JSON mode），
 *   env: T2S_BASE_URL / T2S_API_KEY / T2S_VLM_MODEL。
 */
import { readFileSync } from "node:fs";
import Ajv from "ajv";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCriticSystemPrompt, buildCriticUserPrompt } from "./prompt-critic.js";
import { chatCompletion } from "../../text2skeleton/src/llm.js";
import { extractJSON } from "../../text2skeleton/src/pipeline.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const criticSchema = JSON.parse(readFileSync(join(HERE, "critic-schema.json"), "utf8"));
const ajv = new Ajv({ allErrors: true, strict: false });
const validateCritic = ajv.compile(criticSchema);

/** 校验 VLM 评分输出（结构层）。合法返回 null，否则返回错误数组。 */
export function criticErrors(value) {
  const ok = validateCritic(value);
  if (ok) return null;
  return validateCritic.errors.map((e) => {
    const where = e.instancePath || "(根)";
    if (e.keyword === "additionalProperties") return `${where}: 存在未定义的字段 "${e.params.additionalProperty}"`;
    return `${where}: ${e.message}`;
  });
}

export function createCritic(options = {}) {
  const kind = options.kind ?? process.env.T2S_CRITIC ?? "mock";
  let userText = "";
  let contextSkeleton = null;
  let contextCombo = false;
  /** loop 通过 setUserContext({text, skeleton, subjects}) 注入评分上下文。
   *  多主体时 skeleton 是骨架数组，subjects = {descriptions, layout}。 */
  const setUserContext = ({ text, skeleton, subjects }) => {
    contextSkeleton = skeleton;
    contextCombo = Array.isArray(skeleton);
    userText = buildCriticUserPrompt(text, skeleton, subjects);
  };
  if (kind === "scripted") {
    const responses = [...options.responses];
    let i = 0;
    return {
      kind,
      setUserContext,
      async review() {
        if (i >= responses.length) throw new Error("scripted critic: 评分已耗尽");
        return responses[i++];
      },
    };
  }
  if (kind === "mock") {
    let calls = 0;
    return {
      kind,
      setUserContext,
      // 确定性演示：不看图，按调用序「首轮 5 分 + 挑一个真实椭圆部件给下移建议 → 之后 8 分」。
      async review() {
        const round = calls++;
        if (round === 0 && contextSkeleton) {
          // 多主体：只挑 subject 0 的椭圆，issue 带 subject 序号
          if (contextCombo) {
            const target = contextSkeleton[0]?.parts.find((p) => p.shape?.type === "ellipse");
            if (target) {
              return {
                score: 5, form: 5, consistency: 5,
                verdict: "演示轮：主体 0 位置偏高",
                issues: [{ part: target.id, subject: 0, problem: "位置偏高", suggestion: { field: "cy", delta: "+20" } }],
              };
            }
            // 主体 0 无椭圆部件：无可演示建议，直接给收敛分
            return { score: 8, form: 8, consistency: 8, verdict: "收敛", issues: [] };
          }
          const target = contextSkeleton.parts.find((p) => p.shape?.type === "ellipse");
          if (target) {
            return {
              score: 5, form: 5, consistency: 5,
              verdict: "演示轮：模拟评审发现位置偏高",
              issues: [{ part: target.id, problem: "位置偏高", suggestion: { field: "cy", delta: "+20" } }],
            };
          }
        }
        return { score: 8, form: 8, consistency: 8, verdict: "收敛", issues: [] };
      },
    };
  }
  if (kind === "openai") {
    const baseURL = options.baseURL ?? process.env.T2S_BASE_URL;
    const apiKey = options.apiKey ?? process.env.T2S_API_KEY;
    const model = options.model ?? process.env.T2S_VLM_MODEL;
    const headers = options.headers ?? (process.env.T2S_HEADERS ? JSON.parse(process.env.T2S_HEADERS) : {});
    if (!baseURL || !model || (!apiKey && !Object.keys(headers).length)) {
      throw new Error("openai critic 需要 T2S_BASE_URL / T2S_API_KEY / T2S_VLM_MODEL（或构造参数；网关用自定义头鉴权时可免 apiKey）");
    }
    return {
      kind,
      setUserContext,
      async review({ png, temperature = 0.2 } = {}) {
        const b64 = Buffer.isBuffer(png) ? png.toString("base64") : Buffer.from(png).toString("base64");
        const content = await chatCompletion({
          baseURL,
          apiKey,
          model,
          headers,
          label: "VLM",
          payload: {
            model,
            temperature,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: buildCriticSystemPrompt(contextCombo) },
              {
                role: "user",
                content: [
                  { type: "text", text: userText },
                  { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
                ],
              },
            ],
          },
        });
        // 容错解析：VLM 偶尔用 markdown 栅栏/前后说明包裹 JSON——与语义层同一提取器
        const ex = extractJSON(content);
        if (!ex.ok) throw new Error(`VLM 输出无法解析为 JSON: ${ex.error}`);
        return ex.value;
      },
    };
  }
  throw new Error(`未知 critic kind: ${JSON.stringify(kind)}（scripted/mock/openai）`);
}
