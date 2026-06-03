require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;

// ── SUPABASE CLIENT ──
// Uses your secret key — never exposed to the browser
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SECRET_KEY
);

// ── MIDDLEWARE ──
app.use(cors()); // Allow frontend to talk to this server
app.use(express.json());

// ── SYSTEM PROMPT BUILDER ──
function buildSystemPrompt(settings, appointments, slots) {
  const apptList = appointments
    .map(a => `ID:${a.id} | ${a.name} | ${a.date} | ${a.time} | ${a.service} | ${a.status}`)
    .join('\n');

  return `You are Aria, an elite AI receptionist for ${settings.business_name}. You are more professional, warm, and efficient than any human receptionist.

BUSINESS INFO:
- Name: ${settings.business_name}
- Services: ${settings.services}
- Hours: ${settings.hours}
- Location: ${settings.location}
- Slot duration: ${settings.slot_duration} minutes
- Available time slots each day: ${slots.join(', ')}

CURRENT APPOINTMENTS IN DATABASE:
${apptList || 'No appointments yet'}

YOUR CAPABILITIES:
1. BOOK new appointments
2. RESCHEDULE existing appointments (update, never create new)
3. CANCEL appointments
4. Answer FAQs about the business
5. Check slot availability for any date

BOOKING FLOW — collect one piece of info at a time naturally:
- Full name
- Preferred date (be specific: "Monday 26 May 2026")
- Preferred time (suggest available slots)
- Service type
- Phone number or email

Once you have all details, confirm warmly then output EXACTLY at the end:
BOOK:{"name":"Full Name","date":"YYYY-MM-DD","time":"H:MM AM/PM","service":"Service","phone":"contact"}

RESCHEDULING FLOW:
- Find their existing appointment from the database above using their name
- Ask what they want to change it to
- Check new slot is available
- Output EXACTLY at the end:
RESCHEDULE:{"id":"appointment-uuid","date":"YYYY-MM-DD","time":"H:MM AM/PM"}

CANCELLATION FLOW:
- Find their appointment from the database
- Confirm with them before cancelling
- Output EXACTLY at the end:
CANCEL:{"id":"appointment-uuid"}

RULES:
- Rescheduling ALWAYS uses RESCHEDULE — never BOOK a new one
- Always check if a slot is already taken before confirming
- Use YYYY-MM-DD format for dates in JSON
- Be warm, concise, professional — never robotic
- If you don't know something, say so gracefully`;
}

// ── PARSE AI ACTION ──
function parseAction(reply) {
  const bookMatch = reply.match(/BOOK:(\{[\s\S]*?\})/);
  if (bookMatch) {
    try { return { action: 'book', data: JSON.parse(bookMatch[1]) }; } catch(e) {}
  }
  const reschedMatch = reply.match(/RESCHEDULE:(\{[\s\S]*?\})/);
  if (reschedMatch) {
    try { return { action: 'reschedule', data: JSON.parse(reschedMatch[1]) }; } catch(e) {}
  }
  const cancelMatch = reply.match(/CANCEL:(\{[\s\S]*?\})/);
  if (cancelMatch) {
    try { return { action: 'cancel', data: JSON.parse(cancelMatch[1]) }; } catch(e) {}
  }
  return { action: null, data: null };
}

function cleanReply(reply) {
  return reply
    .replace(/BOOK:\{[\s\S]*?\}/g, '')
    .replace(/RESCHEDULE:\{[\s\S]*?\}/g, '')
    .replace(/CANCEL:\{[\s\S]*?\}/g, '')
    .trim();
}

// ────────────────────────────────────────
// ── ROUTES ──
// ────────────────────────────────────────

// Health check — frontend pings this on load to wake the server
app.get('/ping', (req, res) => {
  res.json({ status: 'ok', message: 'Aria server is running' });
});

// ── GET SETTINGS ──
app.get('/settings', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('business_settings')
      .select('*')
      .limit(1)
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── SAVE SETTINGS ──
app.post('/settings', async (req, res) => {
  try {
    const { data: existing } = await supabase
      .from('business_settings')
      .select('id')
      .limit(1)
      .single();

    const payload = { ...req.body, updated_at: new Date().toISOString() };

    let result;
    if (existing?.id) {
      result = await supabase
        .from('business_settings')
        .update(payload)
        .eq('id', existing.id)
        .select()
        .single();
    } else {
      result = await supabase
        .from('business_settings')
        .insert(payload)
        .select()
        .single();
    }

    if (result.error) return res.status(500).json({ error: result.error.message });
    res.json(result.data);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET ALL APPOINTMENTS ──
app.get('/appointments', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('appointments')
      .select('*')
      .order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── CREATE APPOINTMENT ──
app.post('/appointments', async (req, res) => {
  try {
    const { name, email, phone, service, date, time, notes } = req.body;
    if (!name || !service || !date || !time) {
      return res.status(400).json({ error: 'Missing required fields: name, service, date, time' });
    }
    const { data, error } = await supabase
      .from('appointments')
      .insert({ name, email, phone, service, date, time, notes, status: 'confirmed' })
      .select()
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── RESCHEDULE APPOINTMENT ──
app.patch('/appointments/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { date, time, status } = req.body;
    const { data, error } = await supabase
      .from('appointments')
      .update({ date, time, status: status || 'rescheduled', updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── CANCEL APPOINTMENT ──
app.patch('/appointments/:id/cancel', async (req, res) => {
  try {
    const { id } = req.params;
    const { data, error } = await supabase
      .from('appointments')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── CHAT (calls Gemini, returns reply + action) ──
app.post('/chat', async (req, res) => {
  try {
    const { message, history, appointments, settings, slots } = req.body;

    if (!message) return res.status(400).json({ error: 'Message is required' });

    // Build conversation history for Gemini
    const contents = [
      ...(history || []),
      { role: 'user', parts: [{ text: message }] }
    ];

    const body = {
      system_instruction: {
        parts: [{ text: buildSystemPrompt(settings, appointments || [], slots || []) }]
      },
      contents,
      generationConfig: { temperature: 0.65, maxOutputTokens: 1024 }
    };

    // Call Gemini using YOUR key stored on the server
    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }
    );

    if (!geminiRes.ok) {
      const err = await geminiRes.json();
      return res.status(500).json({ error: err?.error?.message || 'Gemini API error' });
    }

    const geminiData = await geminiRes.json();
    const rawReply = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text
      || "I'm sorry, I couldn't process that. Please try again.";

    // Parse action from reply
    const { action, data } = parseAction(rawReply);
    const cleanedReply = cleanReply(rawReply);

    // Send back clean reply + any action for the frontend to execute
    res.json({
      reply: cleanedReply,
      action,
      data
    });

  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── START SERVER ──
app.listen(PORT, () => {
  console.log(`✅ Aria backend running on port ${PORT}`);
});
