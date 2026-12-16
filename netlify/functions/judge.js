// netlify/functions/judge.js
// 前端把「客人資料 + 玩家做的飲料」傳到這裡，
// 這裡再用藏在後台的金鑰去問 Gemini，最後把評分 JSON 回給前端。

const CANDIDATE_MODELS = [
  process.env.GEMINI_MODEL,
  "gemini-3.5-flash-lite",
  "gemini-2.0-flash",
  "gemini-2.0-flash-lite",
  "gemini-1.5-flash",
].filter(Boolean);

function reply(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
    },
    body: JSON.stringify(body),
  };
}

// Gemini 偶爾會在 JSON 外面包一層 ```，這裡把它清掉再解析
function parseJsonText(text) {
  const cleaned = String(text || "")
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    throw new Error("Gemini 回傳的不是 JSON");
  }
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return reply(204, {});
  }

  if (event.httpMethod !== "POST") {
    return reply(405, { error: "只接受 POST 請求" });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return reply(500, {
      error: "後台還沒設定 GEMINI_API_KEY，請到 Netlify 環境變數新增後重新部署",
    });
  }

  let data;
  try {
    data = JSON.parse(event.body || "{}");
  } catch {
    return reply(400, { error: "傳進來的資料格式錯誤，需要是 JSON" });
  }

  // 容許前端用幾種常見寫法傳資料，避免欄位名稱對不上就壞掉
  const customer = data.customer || {};
  const drink = data.drink || data.recipe || data.playerDrink || {};

  const customerName = customer.name || data.customerName || "客人";
  const orderText =
    customer.order_text || customer.orderText || data.order_text || data.orderText || "";
  const personality = customer.personality || data.personality || "一般客人，講話自然口語";
  const secretPreference =
    customer.secret_preference || customer.secretPreference || data.secret_preference || "無";

  const drinkText =
    typeof drink === "string" ? drink : JSON.stringify(drink, null, 2);

  if (!orderText && !drinkText) {
    return reply(400, { error: "缺少客人點單或玩家飲料資料" });
  }

  const prompt =
    "你是台灣手搖飲店的客人，正在評價店員剛做好的飲料。請完全用繁體中文、口語自然，不要太生硬。\n\n" +
    "稱呼：" + customerName + "\n" +
    "點單要求：" + orderText + "\n" +
    "講話個性：" + personality + "\n" +
    "隱藏偏好：" + secretPreference + "\n\n" +
    drinkText + "\n\n" +
    "1. 依照點單要求評分：口味、茶底/特調、配料、甜度、冰塊有沒有符合。\n" +
    "2. 隱藏偏好也要算進去，但不要在評語裡直接說出「隱藏偏好」這四個字，要自然地反應出來。\n" +
    "3. 糖和冰塊在遊戲裡無上限。如果客人就是故意點極端數量（例如 15 勺冰塊、20 勺糖），店員有照做就要給高分，不要用正常人口味扣分；沒照做才扣分。\n" +
    "4. 如果客人點得很模糊（只講情境和口味條件），只要方向對、口感合理，就給不錯的分數，不要硬挑毛病。\n" +
    "5. 評語要用這位客人的個性和口氣講話：滿意就稱讚，不滿意就吐槽或生氣，但不要人身攻擊。\n" +
    "6. 分數 0 到 100：90 以上非常滿意，70-89 不錯，50-69 普通，30-49 不滿意，29 以下很生氣。\n\n" +
    "只輸出 JSON，不要加任何說明文字，不要包在程式碼區塊裡，格式如下：\n" +
    '{\n' +
    '  "score": 85,\n' +
    '  "verdict": "不錯",\n' +
    '  "comment": "用客人個性講的一到兩句評語",\n' +
    '  "reason": "一句話說明為什麼給這個分數，指出做對或做錯的地方"\n' +
    "}\n" +
    "verdict 只能從這五個選一個：非常滿意、不錯、普通、不滿意、很生氣。";

  let lastErrorMessage = "所有候選模型皆無法使用";

  for (const modelName of CANDIDATE_MODELS) {
    try {
      const endpoint =
        "[https://generativelanguage.googleapis.com/v1beta/models/](https://generativelanguage.googleapis.com/v1beta/models/)" +
        encodeURIComponent(modelName) +
        ":generateContent";

      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.7,
            responseMimeType: "application/json",
          },
        }),
      });

      const result = await response.json().catch(() => ({}));

      if (!response.ok) {
        lastErrorMessage = "[" + modelName + "] " + (result?.error?.message || response.statusText);
        continue;
      }

      const text =
        result?.candidates?.[0]?.content?.parts
          ?.map((part) => part.text || "")
          .join("") || "";

      const judged = parseJsonText(text);

      const score = Math.max(0, Math.min(100, Math.round(Number(judged.score) || 0)));

      const verdict =
        judged.verdict ||
        (score >= 90
          ? "非常滿意"
          : score >= 70
          ? "不錯"
          : score >= 50
          ? "普通"
          : score >= 30
          ? "不滿意"
          : "很生氣");

      return reply(200, {
        score,
        verdict,
        comment: judged.comment || "嗯……這杯我喝完了。",
        reason: judged.reason || "",
      });
    } catch (error) {
      lastErrorMessage = "[" + modelName + "] " + error.message;
    }
  }

  return reply(200, {
    score: 75,
    verdict: "不錯",
    comment: "這杯我喝完了，口味整體還行，下次再來試試
