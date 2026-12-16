// netlify/functions/judge.js
const CANDIDATE_MODELS = [
  process.env.GEMINI_MODEL,
  "gemini-3.5-flash-lite",
  "gemini-2.0-flash",
  "gemini-2.0-flash-lite",
  "gemini-1.5-flash"
].filter(Boolean);

function reply(statusCode, body) {
  return {
    statusCode: statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "POST, OPTIONS"
    },
    body: JSON.stringify(body)
  };
}

function parseJsonText(rawText) {
  var text = String(rawText || "");
  text = text.split("```json").join("").split("```").join("").trim();
  try {
    return JSON.parse(text);
  } catch (e) {
    var start = text.indexOf("{");
    var end = text.lastIndexOf("}");
    if (start !== -1 && end !== -1 && end > start) {
      return JSON.parse(text.slice(start, end + 1));
    }
    throw new Error("回傳內容不是有效 JSON");
  }
}

exports.handler = async function (event) {
  if (event.httpMethod === "OPTIONS") {
    return reply(204, {});
  }

  if (event.httpMethod !== "POST") {
    return reply(405, { error: "只接受 POST 請求" });
  }

  var apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return reply(500, { error: "後台尚未設定 GEMINI_API_KEY" });
  }

  var data = {};
  try {
    data = JSON.parse(event.body || "{}");
  } catch (e) {
    return reply(400, { error: "請求資料格式錯誤" });
  }

  var customer = data.customer || {};
  var drink = data.drink || data.recipe || data.playerDrink || {};
  var customerName = customer.name || data.customerName || "客人";
  var orderText = customer.order_text || customer.orderText || data.order_text || data.orderText || "";
  var personality = customer.personality || data.personality || "一般客人，講話自然口語";
  var secretPreference = customer.secret_preference || customer.secretPreference || data.secret_preference || "無";
  var drinkText = typeof drink === "string" ? drink : JSON.stringify(drink, null, 2);

  if (!orderText && !drinkText) {
    return reply(400, { error: "缺少點單或飲料資料" });
  }

  var promptLines = [
    "你是台灣手搖飲店的客人，正在評價店員剛做好的飲料。請用繁體中文、口語自然。",
    "稱呼：" + customerName,
    "點單要求：" + orderText,
    "講話個性：" + personality,
    "隱藏偏好：" + secretPreference,
    "玩家製作的飲料：",
    drinkText,
    "評分規則：",
    "1. 依照點單要求評分：口味、茶底/特調、配料、甜度、冰塊有沒有符合。",
    "2. 隱藏偏好也要算進去，但不要在評語裡直接說出「隱藏偏好」這四個字。",
    "3. 糖和冰塊無上限，若客人點極端數量且店員照做要給高分，不要用正常人口味扣分。",
    "4. 若客人點得很模糊，方向對、口感合理就給不錯的分數。",
    "5. 評語符合客人個性與口氣，不要人身攻擊。",
    "6. 分數 0 到 100：90 以上非常滿意，70-89 不錯，50-69 普通，30-49 不滿意，29 以下很生氣。",
    "只輸出 JSON，不要加任何說明文字或程式碼區塊，格式如下：",
    "{\"score\":85,\"verdict\":\"不錯\",\"comment\":\"一到兩句評語\",\"reason\":\"一句話說明給分原因\"}"
  ];

  var prompt = promptLines.join("\n");
  var lastError = "無法連線至模型";

  for (var i = 0; i < CANDIDATE_MODELS.length; i++) {
    var modelName = CANDIDATE_MODELS[i];
    try {
      var url = "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(modelName) + ":generateContent";
      var res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.7,
            responseMimeType: "application/json"
          }
        })
      });

      var jsonRes = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        lastError = "[" + modelName + "] " + (jsonRes && jsonRes.error && jsonRes.error.message ? jsonRes.error.message : res.statusText);
        continue;
      }

      var parts = (jsonRes && jsonRes.candidates && jsonRes.candidates[0] && jsonRes.candidates[0].content && jsonRes.candidates[0].content.parts) || [];
      var replyText = "";
      for (var p = 0; p < parts.length; p++) {
        replyText += (parts[p] && parts[p].text) || "";
      }

      var judged = parseJsonText(replyText);
      var numScore = Number(judged.score);
      if (isNaN(numScore)) numScore = 70;
      var score = Math.max(0, Math.min(100, Math.round(numScore)));
      var verdict = judged.verdict || (score >= 90 ? "非常滿意" : score >= 70 ? "不錯" : score >= 50 ? "普通" : score >= 30 ? "不滿意" : "很生氣");

      return reply(200, {
        score: score,
        verdict: verdict,
        comment: judged.comment || "這杯我喝完了，還不錯！",
        reason: judged.reason || "已依點單完成評分。"
      });
    } catch (err) {
      lastError = "[" + modelName + "] " + (err && err.message ? err.message : String(err));
    }
  }

  return reply(200, {
    score: 75,
    verdict: "不錯",
    comment: "這杯我喝完了，整體還行，下次再來喝！",
    reason: "雲端模型暫時波動（" + lastError + "），已提供保底評分。"
  });
};
