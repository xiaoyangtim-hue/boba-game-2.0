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

  var sysInstruction = typeof data.systemInstruction === "string" ? data.systemInstruction : "";
  var directPrompt = typeof data.prompt === "string" ? data.prompt : "";

  // 判斷這次是「生新客人」還是「飲料評分」
  var isCustomerGen =
    sysInstruction.indexOf("客人生成器") !== -1 ||
    sysInstruction.indexOf("order_text") !== -1 ||
    directPrompt.indexOf("類型的客人") !== -1;

  var customer = data.customer || {};
  var drink = data.drink || data.recipe || data.playerDrink || {};
  var customerName = customer.name || data.customerName || "客人";
  var orderText = customer.order_text || customer.orderText || data.order_text || data.orderText || "";
  var personality = customer.personality || data.personality || "一般客人，講話自然口語";
  var secretPreference = customer.secret_preference || customer.secretPreference || data.secret_preference || "無";
  var drinkText = typeof drink === "string" ? drink : JSON.stringify(drink, null, 2);

  var prompt = directPrompt;
  if (!prompt) {
    if (!orderText && !drinkText) {
      return reply(400, { error: "缺少點單或飲料資料" });
    }
    prompt = [
      "你是台灣手搖飲店的客人，正在評價店員剛做好的飲料。請用繁體中文、口語自然。",
      "稱呼：" + customerName,
      "點單要求：" + orderText,
      "講話個性：" + personality,
      "隱藏偏好：" + secretPreference,
      "玩家製作的飲料：",
      drinkText,
      "只輸出 JSON，不要加任何說明文字或程式碼區塊，格式如下：",
      "{\"score\":85,\"verdict\":\"不錯\",\"comment\":\"一到兩句評語\",\"reason\":\"一句話說明給分原因\"}"
    ].join("\n");
  }

  var finalPrompt = sysInstruction
    ? "系統設定：\n" + sysInstruction + "\n\n使用者輸入：\n" + prompt
    : prompt;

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
          contents: [{ role: "user", parts: [{ text: finalPrompt }] }],
          generationConfig: {
            temperature: isCustomerGen ? 1.0 : 0.7,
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

      // 分流 1：生新客人 → 直接回傳客人 JSON
      if (isCustomerGen) {
        if (judged && judged.name && judged.order_text) {
          return reply(200, {
            name: String(judged.name).slice(0, 20),
            style: String(judged.style || "隨機"),
            order_text: String(judged.order_text),
            personality: String(judged.personality || "隨和自然"),
            secret_preference: String(judged.secret_preference || "重視點單準確度與搖勻口感")
          });
        }
        // 萬一沒拿到客人欄位就繼續試下一個模型
        lastError = "[" + modelName + "] 未回傳完整客人欄位";
        continue;
      }

      // 分流 2：飲料評分 → 維持原本格式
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

  // 所有模型都失敗時的保底回傳
  if (isCustomerGen) {
    return reply(200, {
      name: "剛路過的神秘茶客",
      style: "條件",
      order_text: "給我一杯喝起來順口、不會太甜的茶，冰塊少一點。",
      personality: "語氣神秘但很好相處。",
      secret_preference: "雲端暫時波動（" + lastError + "），重視茶味與低糖。"
    });
  }

  return reply(200, {
    score: 75,
    verdict: "不錯",
    comment: "這杯我喝完了，整體還行，下次再來喝！",
    reason: "雲端模型暫時波動（" + lastError + "），已提供保底評分。"
  });
};
