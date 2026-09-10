require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const { createClient } = require('@supabase/supabase-js');
const sgMail = require('@sendgrid/mail');
sgMail.setApiKey(process.env.SENDGRID_API_KEY);

const app = express();
const PORT = process.env.PORT || 3000;

// ── RATE LIMITER ──
const rateLimitStore = new Map();

function rateLimit({ windowMs, maxRequests, keyGenerator = (req) => req.ip || req.connection.remoteAddress }) {
  return (req, res, next) => {
    const key = keyGenerator(req);
    const now = Date.now();

    if (!rateLimitStore.has(key)) {
      rateLimitStore.set(key, { count: 1, resetTime: now + windowMs });
      return next();
    }

    const record = rateLimitStore.get(key);

    if (now > record.resetTime) {
      record.count = 1;
      record.resetTime = now + windowMs;
      return next();
    }

    if (record.count >= maxRequests) {
      const retryAfter = Math.ceil((record.resetTime - now) / 1000);
      res.setHeader('Retry-After', retryAfter);
      return res.status(429).json({ 
        error: 'Too many requests. Please try again later.',
        retryAfter 
      });
    }

    record.count++;
    next();
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [key, record] of rateLimitStore.entries()) {
    if (now > record.resetTime) {
      rateLimitStore.delete(key);
    }
  }
}, 600000);

for (const key of ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'GEMINI_API_KEY']) {
  if (!process.env[key]) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SECRET_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  }
);

app.use(cors({
  origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',').map(s => s.trim().replace(/\/$/, '')) : true
}));
app.use(express.json({ limit: '100kb' }));

function timingSafeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function requireAdmin(req, res, next) {
  if (!process.env.ADMIN_API_KEY) {
    return res.status(401).json({ error: 'Admin access not configured' });
  }

  const bearer = req.get('Authorization')?.replace(/^Bearer\s+/i, '');
  const headerKey = req.get('x-admin-api-key');
  const provided = bearer || headerKey;

  if (!timingSafeEqual(provided, process.env.ADMIN_API_KEY)) {
    return res.status(401).json({ error: 'Admin access required' });
  }

  next();
}

function publicSettings(row) {
  if (!row) return null;
  return {
    business_name: row.business_name,
    services: row.services,
    hours: row.hours,
    location: row.location,
    slot_duration: row.slot_duration,
    working_days: row.working_days,
    start_time: row.start_time,
    end_time: row.end_time
  };
}

function getSlots(settings) {
  const slots = [];
  const [startHour, startMin] = String(settings.start_time || '09:00').split(':').map(Number);
  const [endHour, endMin] = String(settings.end_time || '18:00').split(':').map(Number);
  const duration = Number(settings.slot_duration || 60);
  let cursor = startHour * 60 + startMin;
  const end = endHour * 60 + endMin;

  while (cursor + duration <= end) {
    const hour = Math.floor(cursor / 60);
    const min = cursor % 60;
    const ampm = hour >= 12 ? 'PM' : 'AM';
    const displayHour = hour > 12 ? hour - 12 : hour === 0 ? 12 : hour;
    slots.push(`${displayHour}:${String(min).padStart(2, '0')} ${ampm}`);
    cursor += duration;
  }

  return slots;
}

function requireDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) {
    throw new Error('Date must use YYYY-MM-DD format');
  }
}

function convertTo24h(time12h) {
  const [time, period] = time12h.split(' ');
  let [hours, minutes] = time.split(':').map(Number);
  if (period === 'PM' && hours !== 12) hours += 12;
  if (period === 'AM' && hours === 12) hours = 0;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

// ── NEW: Build Google Calendar "Add to Calendar" link ──
function buildGoogleCalendarLink(appointment, settings) {
  const date = appointment.date;
  const time24 = convertTo24h(appointment.time);
  const duration = Number(settings.slot_duration || 60);
  
  // Parse as IST (+05:30) since Ratan Vastralaya is in Barabanki, UP
  const start = new Date(`${date}T${time24}:00+05:30`);
  const end = new Date(start.getTime() + duration * 60000);
  
  const fmt = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z/, 'Z');
  
  const text = encodeURIComponent(`Appointment - ${settings.business_name}`);
  const dates = `${fmt(start)}/${fmt(end)}`;
  const details = encodeURIComponent(`Service: ${appointment.service}\nName: ${appointment.name}\nReference: ${appointment.id}`);
  const location = encodeURIComponent(settings.location || '');
  
  return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${text}&dates=${dates}&details=${details}&location=${location}`;
}

function isWorkingDay(settings, dateStr) {
  const dayOfWeek = new Date(dateStr + 'T00:00:00').getDay();
  const workingDays = String(settings.working_days || '1,2,3,4,5,6')
    .split(',')
    .map(s => parseInt(s.trim(), 10))
    .filter(n => !isNaN(n));
  return workingDays.includes(dayOfWeek);
}

async function loadSettings() {
  const { data, error } = await supabase
    .from('business_settings')
    .select('*')
    .order('updated_at', { ascending: false })
    .limit(1)
    .single();

  if (error) throw error;
  return data;
}

async function loadBookedTimes(date) {
  const { data, error } = await supabase
    .from('appointments')
    .select('time')
    .eq('date', date)
    .neq('status', 'cancelled');

  if (error) throw error;
  return new Set((data || []).map(row => row.time));
}

async function publicAvailability(date) {
  requireDate(date);
  const settings = await loadSettings();
  return availabilityForDate(settings, date);
}

async function availabilityForDate(settings, date) {
  if (!isWorkingDay(settings, date)) {
    return {
      date,
      is_working_day: false,
      slots: []
    };
  }

  const slots = getSlots(settings);
  const bookedTimes = await loadBookedTimes(date);

  return {
    date,
    is_working_day: true,
    slots: slots.map(time => ({
      time,
      available: !bookedTimes.has(time)
    }))
  };
}

function cleanAppointmentPayload(body) {
  const payload = {
    name: String(body.name || '').trim(),
    email: body.email ? String(body.email).trim() : null,
    phone: body.phone ? String(body.phone).trim() : null,
    service: String(body.service || '').trim(),
    date: String(body.date || '').trim(),
    time: String(body.time || '').trim(),
    notes: body.notes ? String(body.notes).slice(0, 1000) : null
  };

  if (!payload.name || !payload.service || !payload.date || !payload.time) {
    throw new Error('Missing required fields: name, service, date, time');
  }

  requireDate(payload.date);
  return payload;
}

async function assertSlotAvailable(date, time, excludeId) {
  let query = supabase
    .from('appointments')
    .select('id')
    .eq('date', date)
    .eq('time', time)
    .neq('status', 'cancelled')
    .limit(1);

  if (excludeId) query = query.neq('id', excludeId);

  const { data, error } = await query;
  if (error) throw error;
  if (data && data.length > 0) {
    const err = new Error('That slot is already booked');
    err.status = 409;
    throw err;
  }
}

function parseAction(reply) {
  const bookMatch = reply.match(/BOOK:(\{[\s\S]*?\})/);
  if (bookMatch) {
    try { return { action: 'book', data: JSON.parse(bookMatch[1]) }; } catch(e) {}
  }

  const rescheduleMatch = reply.match(/RESCHEDULE:(\{[\s\S]*?\})/);
  if (rescheduleMatch) {
    try { return { action: 'reschedule', data: JSON.parse(rescheduleMatch[1]) }; } catch(e) {}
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

function buildSystemPrompt(settings, availabilityText) {
  const workingDays = String(settings.working_days || '1,2,3,4,5,6')
    .split(',')
    .map(s => ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][parseInt(s.trim(),10)])
    .filter(Boolean)
    .join(', ');

  return `You are Aria, an AI receptionist for ${settings.business_name}.

BUSINESS INFO:
- Name: ${settings.business_name}
- Services: ${settings.services}
- Hours: ${settings.hours}
- Location: ${settings.location}
- Slot duration: ${settings.slot_duration} minutes
- Working days: ${workingDays}

AVAILABILITY:
${availabilityText}

BOOKING FLOW:
- Collect full name, preferred date, preferred time, service type, email, and phone.
- Email is MANDATORY. Always ask for it if not provided. Phone is optional.
- Only offer slots marked available.
- Only book on working days (${workingDays}). If someone asks for a non-working day, politely decline and suggest the next available working day.
- Once all booking details are confirmed, output EXACTLY at the end:
BOOK:{"name":"Full Name","date":"YYYY-MM-DD","time":"H:MM AM/PM","service":"Service","email":"customer@email.com","phone":"optional-phone"}
- IMPORTANT: The email field MUST be present in the BOOK JSON. Never omit it.

RESCHEDULING FLOW:
- If customer wants to reschedule, you MUST ask for:
  1. Their appointment reference ID (shown after booking)
  2. Their email address (for verification)
- Verify the ID and email match a confirmed booking.
- Ask for new preferred date and time. Ensure it's a working day.
- Check availability and confirm.
- Output EXACTLY at the end:
RESCHEDULE:{"id":"appointment-id","date":"YYYY-MM-DD","time":"H:MM AM/PM","email":"customer-email"}

CANCELLATION FLOW:
- If customer wants to cancel, you MUST ask for:
  1. Their appointment reference ID (shown after booking)
  2. Their email address (for verification)
- Verify the ID and email match a confirmed booking.
- Confirm the cancellation.
- Output EXACTLY at the end:
CANCEL:{"id":"appointment-id","email":"customer-email"}

CHECK-IN AWARENESS:
- Customers can check in via the link in their confirmation email or by telling you "I have arrived".
- When a customer checks in, their status changes from "confirmed" to "checked-in".
- If the business owner asks "Who is here today?" or "Who has checked in?", you can tell them:
  - Names and services of checked-in customers
  - Names of confirmed but not yet checked-in customers
  - Do NOT share contact details (email, phone) or reference IDs
- No-show emails are only sent to customers who are still "confirmed" (not checked-in) after their appointment time.

PRIVACY RULES:
- Never disclose customer phone numbers, emails, or appointment reference IDs to unauthorized users.
- If someone asks about an existing booking, ask them to contact the business or use a verified admin channel.
- You may say whether a time slot is available or unavailable, but not who booked it.
- You may share customer names and service types with the business owner when asked about today's attendance.
- Be warm, concise, and professional.`;
}

async function sendNotificationEmail({ to, subject, html, text }) {
  const fromEmail = process.env.SENDGRID_FROM_EMAIL || 'receptionistaria@gmail.com';
  console.log('=== EMAIL ATTEMPT ===');
  console.log('To:', to);
  console.log('Subject:', subject);

  try {
    const msg = {
      to,
      from: `Aria AI Receptionist <${fromEmail}>`,
      subject,
      html,
      text
    };

    const [response] = await sgMail.send(msg);
    console.log('✅ EMAIL SENT to:', to, '| Status:', response.statusCode);
    return { id: 'sendgrid-' + Date.now() };
  } catch (err) {
    console.error('❌ EMAIL FAILED to:', to);
    console.error('Error:', err.message);
    if (err.response) {
      console.error('Status:', err.response.statusCode);
      console.error('Body:', JSON.stringify(err.response.body, null, 2));
    }
    return null;
  }
}

async function sendReminder(appointment, type) {
  const settings = await loadSettings();
  const businessEmail = process.env.BUSINESS_NOTIFY_EMAIL || settings.business_notify_email;

  const templates = {
    '24h': {
      subject: `Reminder: Your appointment tomorrow at ${appointment.time}`,
      html: `
        <h2>Appointment Reminder</h2>
        <p>Hi ${appointment.name},</p>
        <p>This is a friendly reminder about your appointment <strong>tomorrow</strong>:</p>
        <p><strong>Date:</strong> ${appointment.date}<br>
        <strong>Time:</strong> ${appointment.time}<br>
        <strong>Service:</strong> ${appointment.service}<br>
        <strong>Business:</strong> ${settings.business_name}</p>
        <p>Reference ID: ${appointment.id}</p>
        <p>Need to reschedule? Just message us!</p>
      `
    },
    '1h': {
      subject: `Your appointment is in 1 hour!`,
      html: `
        <h2>Appointment Starting Soon</h2>
        <p>Hi ${appointment.name},</p>
        <p>Your appointment is <strong>in 1 hour</strong>:</p>
        <p><strong>Time:</strong> ${appointment.time}<br>
        <strong>Service:</strong> ${appointment.service}<br>
        <strong>Business:</strong> ${settings.business_name}</p>
        <p>Reference ID: ${appointment.id}</p>
        <p>See you soon!</p>
      `
    },
    'no-show': {
      subject: `We missed you - ${settings.business_name}`,
      html: `
        <h2>We Missed You</h2>
        <p>Hi ${appointment.name},</p>
        <p>We noticed you missed your appointment today:</p>
        <p><strong>Date:</strong> ${appointment.date}<br>
        <strong>Time:</strong> ${appointment.time}<br>
        <strong>Service:</strong> ${appointment.service}</p>
        <p>Would you like to reschedule? Just reply here.</p>
      `
    }
  };

  const template = templates[type];
  if (!template) return;

  console.log(`[SEND REMINDER] type=${type} to=${appointment.email || 'NO EMAIL'} business=${businessEmail || 'NONE'}`);

  if (appointment.email) {
    console.log(`  → Sending ${type} reminder to customer: ${appointment.email}`);
    await sendNotificationEmail({
      to: appointment.email,
      subject: template.subject,
      html: template.html,
      text: template.html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
    });
  }

  if (type === 'no-show' && businessEmail) {
    console.log(`  → Sending no-show alert to business: ${businessEmail}`);
    await sendNotificationEmail({
      to: businessEmail,
      subject: `No-show: ${appointment.name}`,
      html: `
        <h2>Customer No-show</h2>
        <p><strong>Customer:</strong> ${appointment.name}</p>
        <p><strong>Date:</strong> ${appointment.date}</p>
        <p><strong>Time:</strong> ${appointment.time}</p>
        <p><strong>Service:</strong> ${appointment.service}</p>
        <p><strong>Contact:</strong> ${appointment.email || appointment.phone || 'N/A'}</p>
      `,
      text: `No-show: ${appointment.name} for ${appointment.service} on ${appointment.date} at ${appointment.time}`
    });
  }
}

app.get('/ping', (req, res) => {
  res.json({ status: 'ok', message: 'Aria server is running' });
});

app.get('/settings', async (req, res) => {
  try {
    res.json(publicSettings(await loadSettings()));
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/availability', async (req, res) => {
  try {
    res.json(await publicAvailability(req.query.date));
  } catch(e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

app.post('/chat', rateLimit({ windowMs: 60000, maxRequests: 20 }), async (req, res) => {
  try {
    const { message, history } = req.body;
    if (!message) return res.status(400).json({ error: 'Message is required' });

    const settings = await loadSettings();
    const start = new Date();
    const availabilityRows = await Promise.all(
      Array.from({ length: 14 }, async (_, offset) => {
        const day = new Date(start);
        day.setDate(start.getDate() + offset);
        return availabilityForDate(settings, day.toISOString().slice(0, 10));
      })
    );
    const availabilityText = availabilityRows
      .flatMap(day => day.slots.map(slot => `${day.date} ${slot.time}: ${slot.available ? 'available' : 'unavailable'}`))
      .join('\n');

    const body = {
      system_instruction: {
        parts: [{ text: buildSystemPrompt(settings, availabilityText) }]
      },
      contents: [
        ...(history || []).slice(-12),
        { role: 'user', parts: [{ text: message }] }
      ],
      generationConfig: { temperature: 0.55, maxOutputTokens: 1024 }
    };

    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }
    );

    if (!geminiRes.ok) {
      const err = await geminiRes.json().catch(() => ({}));
      return res.status(500).json({ error: err?.error?.message || 'Gemini API error' });
    }

    const geminiData = await geminiRes.json();
    const rawReply = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text
      || "I'm sorry, I couldn't process that. Please try again.";
    const { action, data } = parseAction(rawReply);
    console.log('=== GEMINI ACTION ===');
    console.log('Action:', action);
    console.log('Data:', JSON.stringify(data, null, 2));

    res.json({
      reply: cleanReply(rawReply),
      action,
      data
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/appointments', rateLimit({ windowMs: 3600000, maxRequests: 5 }), async (req, res) => {
  try {
    const payload = cleanAppointmentPayload(req.body);
    console.log('=== BOOKING PAYLOAD ===');
    console.log('Email:', payload.email);
    console.log('Phone:', payload.phone);
    console.log('Has email?', !!payload.email);

    const settings = await loadSettings();
    if (!isWorkingDay(settings, payload.date)) {
      const err = new Error('This business is closed on that day. Please choose a working day.');
      err.status = 400;
      throw err;
    }

    await assertSlotAvailable(payload.date, payload.time);

    const { data, error } = await supabase
      .from('appointments')
      .insert({ ...payload, status: 'confirmed' })
      .select()
      .single();

    if (error) return res.status(500).json({ error: error.message });

    const businessEmail = process.env.BUSINESS_NOTIFY_EMAIL || settings.business_notify_email;

    if (payload.email) {
      const checkInUrl = `${process.env.FRONTEND_URL || 'https://aria-frontend.onrender.com'}?checkin=true&id=${data.id}&email=${encodeURIComponent(payload.email)}`;
      const calendarUrl = buildGoogleCalendarLink(data, settings);
      
      await sendNotificationEmail({
        to: payload.email,
        subject: `Appointment Confirmed - ${settings.business_name}`,
        html: `
          <h2>Your appointment is confirmed!</h2>
          <p><strong>Business:</strong> ${settings.business_name}</p>
          <p><strong>Service:</strong> ${payload.service}</p>
          <p><strong>Date:</strong> ${payload.date}</p>
          <p><strong>Time:</strong> ${payload.time}</p>
          <p><strong>Name:</strong> ${payload.name}</p>
          ${payload.phone ? `<p><strong>Phone:</strong> ${payload.phone}</p>` : ''}
          <p><strong>Reference ID:</strong> ${data.id}</p>
          <hr style="border:none;border-top:1px solid #eee;margin:20px 0">
          <p><strong>📍 When you arrive:</strong></p>
          <p>Click the button below to check in and let us know you've arrived:</p>
          <p><a href="${checkInUrl}" style="display:inline-block;padding:12px 24px;background:#6e5df4;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">✅ Check In</a></p>
          <p style="font-size:12px;color:#888">Or copy this link: ${checkInUrl}</p>
          <hr style="border:none;border-top:1px solid #eee;margin:20px 0">
          <p><strong>📅 Save to your calendar:</strong></p>
          <p><a href="${calendarUrl}" style="display:inline-block;padding:10px 20px;background:#4285F4;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">🗓️ Add to Google Calendar</a></p>
          <p style="font-size:12px;color:#888">Click to add this appointment to your personal Google Calendar.</p>
          <hr style="border:none;border-top:1px solid #eee;margin:20px 0">
          <p style="font-size:12px;color:#888">Save this reference ID for rescheduling or cancellation.</p>
        `,
        text: `Your appointment with ${settings.business_name} is confirmed for ${payload.date} at ${payload.time} for ${payload.service}. Reference ID: ${data.id}. Check in when you arrive: ${checkInUrl} | Add to Google Calendar: ${calendarUrl}`
      });
    }

    if (businessEmail) {
      await sendNotificationEmail({
        to: businessEmail,
        subject: `New Booking - ${payload.service}`,
        html: `
          <h2>New appointment booked!</h2>
          <p><strong>Customer:</strong> ${payload.name}</p>
          <p><strong>Service:</strong> ${payload.service}</p>
          <p><strong>Date:</strong> ${payload.date}</p>
          <p><strong>Time:</strong> ${payload.time}</p>
          <p><strong>Email:</strong> ${payload.email || 'Not provided'}</p>
          <p><strong>Phone:</strong> ${payload.phone || 'Not provided'}</p>
          ${payload.notes ? `<p><strong>Notes:</strong> ${payload.notes}</p>` : ''}
        `,
        text: `New booking from ${payload.name} for ${payload.service} on ${payload.date} at ${payload.time}.`
      });
    }

    res.status(201).json(data);
  } catch(e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

app.get('/appointments', requireAdmin, async (req, res) => {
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

app.patch('/appointments/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const payload = {
      date: req.body.date,
      time: req.body.time,
      status: req.body.status || 'rescheduled',
      updated_at: new Date().toISOString()
    };

    requireDate(payload.date);
    await assertSlotAvailable(payload.date, payload.time, id);

    const { data: original } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', id)
      .single();

    const { data, error } = await supabase
      .from('appointments')
      .update(payload)
      .eq('id', id)
      .select()
      .single();

    if (error) return res.status(500).json({ error: error.message });

    const settings = await loadSettings();
    const businessEmail = process.env.BUSINESS_NOTIFY_EMAIL || settings.business_notify_email;
    const calendarUrl = buildGoogleCalendarLink(data, settings);

    if (original.email) {
      await sendNotificationEmail({
        to: original.email,
        subject: `Appointment Rescheduled - ${settings.business_name}`,
        html: `
          <h2>Your appointment has been rescheduled</h2>
          <p><strong>Business:</strong> ${settings.business_name}</p>
          <p><strong>Service:</strong> ${original.service}</p>
          <p><strong>New Date:</strong> ${payload.date}</p>
          <p><strong>New Time:</strong> ${payload.time}</p>
          <p><strong>Previous:</strong> ${original.date} at ${original.time}</p>
          <hr style="border:none;border-top:1px solid #eee;margin:20px 0">
          <p><strong>📅 Updated calendar entry:</strong></p>
          <p><a href="${calendarUrl}" style="display:inline-block;padding:10px 20px;background:#4285F4;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">🗓️ Add to Google Calendar</a></p>
        `,
        text: `Your appointment with ${settings.business_name} has been rescheduled to ${payload.date} at ${payload.time}. Add to calendar: ${calendarUrl}`
      });
    }

    if (businessEmail) {
      await sendNotificationEmail({
        to: businessEmail,
        subject: `Appointment Rescheduled - ${original.name}`,
        html: `
          <h2>Appointment rescheduled</h2>
          <p><strong>Customer:</strong> ${original.name}</p>
          <p><strong>Service:</strong> ${original.service}</p>
          <p><strong>New Date:</strong> ${payload.date}</p>
          <p><strong>New Time:</strong> ${payload.time}</p>
          <p><strong>Previous:</strong> ${original.date} at ${original.time}</p>
        `,
        text: `Appointment for ${original.name} rescheduled to ${payload.date} at ${payload.time}.`
      });
    }

    res.json(data);
  } catch(e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

app.patch('/appointments/:id/cancel', requireAdmin, async (req, res) => {
  try {
    const { data: original } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', req.params.id)
      .single();

    const { data, error } = await supabase
      .from('appointments')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .select()
      .single();

    if (error) return res.status(500).json({ error: error.message });

    const settings = await loadSettings();
    const businessEmail = process.env.BUSINESS_NOTIFY_EMAIL || settings.business_notify_email;

    if (original.email) {
      await sendNotificationEmail({
        to: original.email,
        subject: `Appointment Cancelled - ${settings.business_name}`,
        html: `
          <h2>Your appointment has been cancelled</h2>
          <p><strong>Business:</strong> ${settings.business_name}</p>
          <p><strong>Service:</strong> ${original.service}</p>
          <p><strong>Date:</strong> ${original.date}</p>
          <p><strong>Time:</strong> ${original.time}</p>
          <p>If you have questions, please contact us.</p>
        `,
        text: `Your appointment with ${settings.business_name} on ${original.date} at ${original.time} has been cancelled.`
      });
    }

    if (businessEmail) {
      await sendNotificationEmail({
        to: businessEmail,
        subject: `Appointment Cancelled - ${original.name}`,
        html: `
          <h2>Appointment cancelled</h2>
          <p><strong>Customer:</strong> ${original.name}</p>
          <p><strong>Service:</strong> ${original.service}</p>
          <p><strong>Date:</strong> ${original.date}</p>
          <p><strong>Time:</strong> ${original.time}</p>
        `,
        text: `Appointment for ${original.name} on ${original.date} at ${original.time} has been cancelled.`
      });
    }

    res.json(data);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/settings', requireAdmin, async (req, res) => {
  try {
    const existing = await loadSettings();
    const payload = {
      business_name: req.body.business_name,
      services: req.body.services,
      hours: req.body.hours,
      location: req.body.location,
      slot_duration: req.body.slot_duration,
      working_days: req.body.working_days,
      start_time: req.body.start_time,
      end_time: req.body.end_time,
      updated_at: new Date().toISOString()
    };

    const { data, error } = await supabase
      .from('business_settings')
      .update(payload)
      .eq('id', existing.id)
      .select()
      .single();

    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/appointments/reschedule', rateLimit({ windowMs: 3600000, maxRequests: 5 }), async (req, res) => {
  try {
    const { id, date, time, email } = req.body;

    if (!id || !date || !time || !email) {
      return res.status(400).json({ error: 'Appointment ID, date, time, and email are required' });
    }

    requireDate(date);

    const { data: original, error: findError } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', id)
      .single();

    if (findError || !original) {
      return res.status(404).json({ error: 'Appointment not found' });
    }

    const providedEmail = String(email).trim().toLowerCase();
    const storedEmail = String(original.email || '').trim().toLowerCase();
    if (providedEmail !== storedEmail) {
      return res.status(403).json({ error: 'Email does not match this appointment' });
    }

    if (original.status === 'cancelled') {
      return res.status(400).json({ error: 'Cannot reschedule a cancelled appointment' });
    }

    const settings = await loadSettings();
    if (!isWorkingDay(settings, date)) {
      return res.status(400).json({ error: 'This business is closed on that day. Please choose a working day.' });
    }

    await assertSlotAvailable(date, time, id);

    const { data, error } = await supabase
      .from('appointments')
      .update({ date, time, status: 'rescheduled', updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();

    if (error) return res.status(500).json({ error: error.message });

    const businessEmail = process.env.BUSINESS_NOTIFY_EMAIL || settings.business_notify_email;
    const calendarUrl = buildGoogleCalendarLink(data, settings);

    if (original.email) {
      await sendNotificationEmail({
        to: original.email,
        subject: `Appointment Rescheduled - ${settings.business_name}`,
        html: `
          <h2>Your appointment has been rescheduled</h2>
          <p><strong>Business:</strong> ${settings.business_name}</p>
          <p><strong>Service:</strong> ${original.service}</p>
          <p><strong>New Date:</strong> ${date}</p>
          <p><strong>New Time:</strong> ${time}</p>
          <p><strong>Previous:</strong> ${original.date} at ${original.time}</p>
          <p><strong>Reference:</strong> ${id}</p>
          <hr style="border:none;border-top:1px solid #eee;margin:20px 0">
          <p><strong>📅 Updated calendar entry:</strong></p>
          <p><a href="${calendarUrl}" style="display:inline-block;padding:10px 20px;background:#4285F4;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">🗓️ Add to Google Calendar</a></p>
        `,
        text: `Your appointment with ${settings.business_name} has been rescheduled to ${date} at ${time}. Reference: ${id} | Add to calendar: ${calendarUrl}`
      });
    }

    if (businessEmail) {
      await sendNotificationEmail({
        to: businessEmail,
        subject: `Appointment Rescheduled - ${original.name}`,
        html: `
          <h2>Appointment rescheduled by customer</h2>
          <p><strong>Customer:</strong> ${original.name}</p>
          <p><strong>Service:</strong> ${original.service}</p>
          <p><strong>New Date:</strong> ${date}</p>
          <p><strong>New Time:</strong> ${time}</p>
          <p><strong>Previous:</strong> ${original.date} at ${original.time}</p>
          <p><strong>Reference:</strong> ${id}</p>
        `,
        text: `Appointment for ${original.name} rescheduled to ${date} at ${time}. Reference: ${id}`
      });
    }

    res.json(data);
  } catch(e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

app.post('/appointments/cancel', rateLimit({ windowMs: 3600000, maxRequests: 5 }), async (req, res) => {
  try {
    const { id, email } = req.body;

    if (!id || !email) {
      return res.status(400).json({ error: 'Appointment ID and email are required' });
    }

    const { data: original, error: findError } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', id)
      .single();

    if (findError || !original) {
      return res.status(404).json({ error: 'Appointment not found' });
    }

    const providedEmail = String(email).trim().toLowerCase();
    const storedEmail = String(original.email || '').trim().toLowerCase();
    if (providedEmail !== storedEmail) {
      return res.status(403).json({ error: 'Email does not match this appointment' });
    }

    if (original.status === 'cancelled') {
      return res.status(400).json({ error: 'Appointment is already cancelled' });
    }

    const { data, error } = await supabase
      .from('appointments')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();

    if (error) return res.status(500).json({ error: error.message });

    const settings = await loadSettings();
    const businessEmail = process.env.BUSINESS_NOTIFY_EMAIL || settings.business_notify_email;

    if (original.email) {
      await sendNotificationEmail({
        to: original.email,
        subject: `Appointment Cancelled - ${settings.business_name}`,
        html: `
          <h2>Your appointment has been cancelled</h2>
          <p><strong>Business:</strong> ${settings.business_name}</p>
          <p><strong>Service:</strong> ${original.service}</p>
          <p><strong>Date:</strong> ${original.date}</p>
          <p><strong>Time:</strong> ${original.time}</p>
          <p><strong>Reference:</strong> ${id}</p>
          <p>If you have questions, please contact us.</p>
        `,
        text: `Your appointment with ${settings.business_name} on ${original.date} at ${original.time} has been cancelled. Reference: ${id}`
      });
    }

    if (businessEmail) {
      await sendNotificationEmail({
        to: businessEmail,
        subject: `Appointment Cancelled - ${original.name}`,
        html: `
          <h2>Appointment cancelled by customer</h2>
          <p><strong>Customer:</strong> ${original.name}</p>
          <p><strong>Service:</strong> ${original.service}</p>
          <p><strong>Date:</strong> ${original.date}</p>
          <p><strong>Time:</strong> ${original.time}</p>
          <p><strong>Reference:</strong> ${id}</p>
        `,
        text: `Appointment for ${original.name} on ${original.date} at ${original.time} has been cancelled. Reference: ${id}`
      });
    }

    res.json(data);
  } catch(e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.get('/check-reminders', async (req, res) => {
  const secret = req.query.secret;
  if (secret !== process.env.REMINDER_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const now = new Date();

  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);

  const datesToCheck = [
    yesterday.toISOString().slice(0, 10),
    now.toISOString().slice(0, 10),
    tomorrow.toISOString().slice(0, 10)
  ];

  try {
    const { data: appointments, error } = await supabase
      .from('appointments')
      .select('*')
      .in('date', datesToCheck)
      .in('status', ['confirmed', 'checked-in']);

    if (error) throw error;
    if (!appointments || appointments.length === 0) {
      return res.json({ checked: 0, sent: 0 });
    }

    let sent = 0;
    let skipped = 0;

    for (const appt of appointments) {
      const apptDateTime = new Date(`${appt.date}T${convertTo24h(appt.time)}:00Z`);
      const hoursUntil = (apptDateTime - now) / (1000 * 60 * 60);
      const hoursSince = -hoursUntil;

      console.log(`[REMINDER CHECK] ${appt.name} | ${appt.date} ${appt.time} | apptUTC: ${apptDateTime.toISOString()} | nowUTC: ${now.toISOString()} | hoursUntil: ${hoursUntil.toFixed(2)} | email: ${appt.email || 'NONE'} | reminders_sent: ${JSON.stringify(appt.reminders_sent)}`);

      let reminderType = null;

      if (hoursUntil <= 25 && hoursUntil > 20) {
        reminderType = '24h';
      } else if (hoursUntil <= 2 && hoursUntil > 0.3) {
        reminderType = '1h';
      } else if (hoursSince >= 1 && hoursSince <= 24) {
        reminderType = 'no-show';
      }

      if (!reminderType) {
        console.log(`  → No reminder window matched`);
        continue;
      }
      console.log(`  → Should send: ${reminderType}`);

      const { data: freshAppt, error: fetchError } = await supabase
        .from('appointments')
        .select('reminders_sent')
        .eq('id', appt.id)
        .single();

      if (fetchError) {
        console.error(`Failed to fetch appointment ${appt.id}:`, fetchError.message);
        continue;
      }

      const currentReminders = Array.isArray(freshAppt.reminders_sent) ? freshAppt.reminders_sent : [];

      if (currentReminders.includes(reminderType)) {
        skipped++;
        continue;
      }

      const newReminders = [...currentReminders, reminderType];
      const { error: updateError } = await supabase
        .from('appointments')
        .update({ reminders_sent: newReminders })
        .eq('id', appt.id)
        .filter('reminders_sent', 'cs', `{${reminderType}}`);

      if (updateError) {
        console.log(`Reminder ${reminderType} already sent for ${appt.id} by another process`);
        skipped++;
        continue;
      }

      const { data: verifyAppt } = await supabase
        .from('appointments')
        .select('reminders_sent')
        .eq('id', appt.id)
        .single();

      if (!verifyAppt || !Array.isArray(verifyAppt.reminders_sent) || !verifyAppt.reminders_sent.includes(reminderType)) {
        console.error(`Race condition detected for ${appt.id}, skipping send`);
        continue;
      }

      await sendReminder(appt, reminderType);
      sent++;
      console.log(`✅ ${reminderType} reminder sent to ${appt.email} for ${appt.date} ${appt.time}`);
    }

    res.json({ checked: appointments.length, sent, skipped });
  } catch(e) {
    console.error('Reminder check failed:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/check-in', async (req, res) => {
  try {
    const { id, email } = req.body;
    console.log('[CHECK-IN API] Received:', { id, email });

    if (!id || !email) {
      console.log('[CHECK-IN API] Missing id or email');
      return res.status(400).json({ error: 'Appointment ID and email are required' });
    }

    const { data: appt, error: findError } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', id)
      .single();

    console.log('[CHECK-IN API] Supabase result:', { findError: findError?.message, apptFound: !!appt, apptId: appt?.id, apptEmail: appt?.email, apptStatus: appt?.status });

    if (findError || !appt) {
      console.log('[CHECK-IN API] Appointment not found for id:', id);
      return res.status(404).json({ error: 'Appointment not found' });
    }

    const providedEmail = String(email).trim().toLowerCase();
    const storedEmail = String(appt.email || '').trim().toLowerCase();
    if (providedEmail !== storedEmail) {
      return res.status(403).json({ error: 'Email does not match this appointment' });
    }

    if (appt.status === 'cancelled') {
      return res.status(400).json({ error: 'This appointment has been cancelled' });
    }

    if (appt.status === 'checked-in') {
      return res.status(200).json({ message: 'Already checked in', appointment: appt });
    }

    const { data, error } = await supabase
      .from('appointments')
      .update({ status: 'checked-in', updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();

    if (error) return res.status(500).json({ error: error.message });

    res.json({ message: 'Checked in successfully', appointment: data });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/today', async (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const { data, error } = await supabase
      .from('appointments')
      .select('id, name, service, date, time, status, created_at')
      .eq('date', today)
      .in('status', ['confirmed', 'checked-in'])
      .order('time', { ascending: true });

    if (error) throw error;
    res.json({ date: today, appointments: data || [] });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/monthly-bookings', async (req, res) => {
  try {
    const { year, month } = req.query;
    if (!year || !month) {
      return res.status(400).json({ error: 'year and month are required' });
    }

    const y = parseInt(year, 10);
    const m = parseInt(month, 10);
    if (isNaN(y) || isNaN(m) || m < 1 || m > 12) {
      return res.status(400).json({ error: 'Invalid year or month' });
    }

    const startDate = `${y}-${String(m).padStart(2, '0')}-01`;
    const endDate = `${y}-${String(m).padStart(2, '0')}-${new Date(y, m, 0).getDate()}`;

    const { data, error } = await supabase
      .from('appointments')
      .select('date')
      .gte('date', startDate)
      .lte('date', endDate)
      .neq('status', 'cancelled');

    if (error) throw error;

    const dateMap = {};
    (data || []).forEach(row => {
      dateMap[row.date] = (dateMap[row.date] || 0) + 1;
    });

    res.json({
      year: y,
      month: m,
      bookings: dateMap
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`Aria backend running on port ${PORT}`);
});
