import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Client,
  GatewayIntentBits,
  EmbedBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  ButtonBuilder,
  ButtonStyle,
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
} from 'discord.js';
import { shop, packages, topics, payment, rules, steps, coverImage, gemini, queueFullMessage } from './config.js';

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const DATA_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'shopdata.json'
);

// ข้อมูลสถานะร้านที่บันทึกข้ามการรีสตาร์ท
let savedShop = {
  messageId: null,
  ticketCategoryId: null,
  queueDate: null, // วันที่นับคิว (YYYY-MM-DD)
  queueCount: 0, // จำนวนคิวที่ออกแล้วในวันนี้
};

async function loadShopData() {
  try {
    const raw = await readFile(DATA_FILE, 'utf-8');
    savedShop = { ...savedShop, ...JSON.parse(raw) };
  } catch {
    // ไม่มีไฟล์เก่า ใช้ค่า default
  }
}

async function saveShopData() {
  try {
    await writeFile(DATA_FILE, JSON.stringify(savedShop, null, 2), 'utf-8');
  } catch (err) {
    console.error('❌ บันทึก shopdata ไม่สำเร็จ:', err);
  }
}

// เลขคิวรายวัน (รีเซ็ตตอนเที่ยงคืน/วันใหม่) — ใช้เวลาท้องถิ่น (ไม่ใช่ UTC)
function getTodayStr() {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

// เช็คว่าคิววันนี้เต็มแล้วไหม (นับเฉพาะคิวที่สลิปผ่านแล้ว) — ไม่เพิ่มคิว
function queueIsFull() {
  const today = getTodayStr();
  if (savedShop.queueDate !== today) {
    savedShop.queueDate = today;
    savedShop.queueCount = 0;
  }
  return savedShop.queueCount >= shop.maxQueue;
}

// ให้เลขคิว ถ้าคิวเต็มวันนี้จะคืน { full: true } (ไม่เพิ่มคิว)
function getQueueNo() {
  const today = getTodayStr();
  if (savedShop.queueDate !== today) {
    savedShop.queueDate = today;
    savedShop.queueCount = 0;
  }
  // คิวเต็มแล้ว → ไม่จองได้
  if (savedShop.queueCount >= shop.maxQueue) {
    return { full: true, queueNo: savedShop.queueCount, queueDate: today };
  }
  savedShop.queueCount += 1;
  return {
    full: false,
    queueNo: savedShop.queueCount,
    queueDate: today,
  };
}

async function queueTicket() {
  const q = getQueueNo();
  // บันทึกเฉพาะตอนไม่เต็ม (เต็มแล้วไม่ต้องเขียนไฟล์เพิ่ม)
  if (!q.full) await saveShopData();
  return q;
}

// ─────────────────────────────────────────────────────────
//  สถานะร้าน (เก็บใน memory)
// ─────────────────────────────────────────────────────────
const state = {
  ticketCategoryId: null, // จะsync กับ savedShop
  sellerUserId: null, // ผู้ดูแล/แม่หมอ
};

// ─────────────────────────────────────────────────────────
//  ตัวช่วยสร้าง embed/components
// ─────────────────────────────────────────────────────────

// หน้าแรก: หัวข้อ + กฎ + ขั้นตอน + ภาพ + ปุ่มเริ่มดูดวง
function buildHomeMessage() {
  const embed = new EmbedBuilder()
    .setTitle(`🔮 ${shop.name}`)
    .setColor(0x7c3aed)
    .setImage(coverImage)
    .setDescription(
      `ยินดีต้อนรับสู่ **${shop.name}** ของ ${shop.momName} ✨\n\n` +
        `**🕐 เวลาเปิดร้าน:** ${shop.openTime} ถึง ${shop.closeTime} น.`
    )
    .addFields(
      {
        name: '📜 กฎของร้าน',
        value: rules.map((r) => `• ${r}`).join('\n'),
        inline: false,
      },
      {
        name: '📋 ขั้นตอนการดูดวง',
        value: steps.map((s) => `${s}`).join('\n'),
        inline: false,
      }
    )
    .setFooter({ text: 'กดปุ่มด้านล่างเพื่อเริ่มดูดวง' });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('start_shop')
      .setLabel('🔮 เริ่มดูดวง')
      .setStyle(ButtonStyle.Primary)
  );

  return { embeds: [embed], components: [row] };
}

// ─────────────────────────────────────────────────────────
//  โพสต์/อัปเดตหน้าร้านในช่องที่กำหนด (แสดงคงอยู่ตลอด)
// ─────────────────────────────────────────────────────────
function getShopChannelId() {
  return (
    process.env.SHOP_CHANNEL_ID ||
    process.env.SHOP_CHANNELID ||
    null
  );
}

async function postShopToChannel(channel) {
  if (!channel) throw new Error('ไม่มีช่องที่กำหนด (SHOP_CHANNEL_ID)');

  // ลบข้อความร้านเก่าออกจากช่อง (กันซ้ำ ถ้ามี messageId บันทึกไว้)
  if (savedShop.messageId) {
    try {
      const old = await channel.messages.fetch(savedShop.messageId).catch(() => null);
      if (old) await old.delete().catch(() => {});
    } catch {
      // ถ้าไม่เจอ old ให้ข้ามไป
    }
    savedShop.messageId = null;
  }

  const msg = await channel.send(buildHomeMessage());
  savedShop.messageId = msg.id;
  await saveShopData();

  // ขีดฆ่าข้อความของผู้ใช้เก่าๆ ให้ช่องสะอาดแบบเลือก
  await channel.messages.fetch({ limit: 10 }).catch(() => {});

  return msg;
}

async function ensureShopInChannel(clientInstance) {
  const channelId = getShopChannelId();
  if (!channelId) return;

  const channel = clientInstance.channels.cache.get(channelId);
  const guild = channel?.guild;
  if (!channel || channel.isTextBased?.() !== true) {
    console.warn('⚠️ ไม่พบช่องร้านค้า (SHOP_CHANNEL_ID)');
    return;
  }

  try {
    await postShopToChannel(channel);
    console.log(`✅ หน้าร้านถูกโพสต์ใน #${channel.name} แล้ว`);
  } catch (err) {
    console.error('❌ โพสต์หน้าร้านไม่สำเร็จ:', err);
  }
}

// Select menu: เลือกแพ็กเกจ
function buildPackageSelect() {
  const options = packages.map((p) =>
    new StringSelectMenuOptionBuilder()
      .setLabel(`${p.emoji} ${p.name} — ${p.price} ${shop.currency}`)
      .setDescription(p.description)
      .setValue(p.id)
  );

  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('select_package')
      .setPlaceholder('เลือกแบบที่ต้องการดู...')
      .addOptions(options)
  );
}

// Select menu: เลือกหัวข้อ (เฉพาะแพ็กเกจคำถาม) — เลือกได้สูงสุดตามจำนวนคำถาม แต่ไม่เกินจำนวนหัวข้อที่มี
function buildTopicSelect(pkg) {
  const max = Math.min(pkg?.questionCount ?? 1, topics.length);
  const options = topics.map((t) =>
    new StringSelectMenuOptionBuilder()
      .setLabel(`${t.emoji} ${t.name}`)
      .setValue(t.id)
  );

  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('select_topic')
      .setPlaceholder(
        `เลือกหัวข้อได้สูงสุด ${max} หัวข้อ (${max} ชิ้นต่อแพ็กเกจ)...`
      )
      .setMinValues(1)
      .setMaxValues(max)
      .addOptions(options)
  );
}

function packageEmbed(pkg) {
  return new EmbedBuilder()
    .setTitle(`${pkg.emoji} ${shop.name}`)
    .setColor(0x7c3aed)
    .setDescription(`คุณเลือกแพ็กเกจ **${pkg.name}** (${pkg.price} ${shop.currency})`)
    .addFields({ name: '📝 รายละเอียด', value: pkg.description });
}

function embedPayment(pkg, queueNo) {
  return new EmbedBuilder()
    .setTitle(
      queueNo ? `💳 ชำระเงินค่าดูดวง (คิว #${queueNo})` : '💳 ชำระเงินค่าดูดวง'
    )
    .setColor(0x16a34a)
    .setDescription(
      `แพ็กเกจ **${pkg.name}** มูลค่า **${pkg.price} ${shop.currency}**\n\n` +
        `**วิธีการชำระเงิน:**\n` +
        `• ${payment.bankName}\n` +
        `• ชื่อบัญชี: ${payment.accountName}\n` +
        `• เลขบัญชี: **${payment.accountNumber}**\n` +
        `• พร้อมเพย์: **${payment.promptpayNumber}**\n\n` +
        `โอนเงินแล้วกดปุ่ม **แจ้งชำระเงิน** แล้ว**แนบรูปสลิปในช่องนี้** เพื่อตรวจสอบอัตโนมัติ 🧾\n\n` +
        `⏳ ยังไม่นับคิว เลขคิวจะถูกจัดสรรให้อัตโนมัติเมื่อสลิปผ่านการตรวจ`
    )
    .setImage(payment.qrUrl)
    .setFooter({ text: '✅ บอทตรวจสอบสลิปอัตโนมัติ (ยอดเงิน + เลขอ้างอิง + กันสลิปซ้ำ)' });
}

// ปุ่มปิดทิกเก็ต (เฉพาะแม่หมอ/ผู้ดูแล) — กดได้เฉพาะผู้ใช้งานที่ตั้งไว้
function buildCloseButton() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('close_ticket')
      .setLabel('🔒 ปิดทิกเก็ต (เฉพาะแม่หมอ)')
      .setStyle(ButtonStyle.Danger)
  );
}

// ─────────────────────────────────────────────────────────
//  สร้างทิกเก็ต (ห้องใหม่ส่วนตัว)
//  รับ: { guild, customerUserId, customerName, pkg, topicNames }
//  (queueNo = null แปลว่ายังไม่รู้เลขคิว จัดสรรให้เมื่อสลิปผ่านเท่านั้น)
// ─────────────────────────────────────────────────────────
async function openTicket({
  guild,
  customerUserId,
  customerName,
  pkg,
  topicNames = [],
  queueNo = null,
}) {
  if (!guild) throw new Error('ไม่มี guild');

  // หา category ทิกเก็ต (ถ้ายังไม่มีให้สร้างใหม่)
  let category = savedShop.ticketCategoryId
    ? guild.channels.cache.get(savedShop.ticketCategoryId)
    : null;

  if (!category) {
    category = await guild.channels.create({
      name: '🔮 ทิกเก็ตดูดวง',
      type: ChannelType.GuildCategory,
    });
    savedShop.ticketCategoryId = category.id;
    state.ticketCategoryId = category.id;
    await saveShopData();
  }

  const username = (customerName || 'user').replace(/[^\w-]/g, '');
  const channel = await guild.channels.create({
    name: `${queueNo ? `คิว${queueNo}-` : ''}${username}`,
    type: ChannelType.GuildText,
    parent: category.id,
    permissionOverwrites: [
      {
        id: guild.id,
        deny: [PermissionFlagsBits.ViewChannel],
      },
      {
        id: customerUserId,
        allow: [PermissionFlagsBits.ViewChannel],
      },
      {
        id: client.user.id,
        allow: [PermissionFlagsBits.ViewChannel],
      },
      ...(state.sellerUserId
        ? [{ id: state.sellerUserId, allow: [PermissionFlagsBits.ViewChannel] }]
        : []),
    ],
  });

  const confirm = new EmbedBuilder()
    .setTitle(`🎫 ทิกเก็ตของคุณ${queueNo ? ` (คิวที่ #${queueNo})` : ''}`)
    .setColor(0x16a34a)
    .setDescription(
      (queueNo ? `**คิวที่:** #${queueNo}\n` : `**สถานะ:** ⏳ ยังไม่ได้รับเลขคิว (รับเมื่อตรวจสลิปผ่านแล้ว)\n`) +
        `**แพ็กเกจ:** ${pkg.name} (${pkg.price} ${shop.currency})\n` +
        `${topicNames?.length ? `**หัวข้อที่เลือก:** ${topicNames.join(', ')}\n` : ''}\n` +
        `**ขั้นตอน:**\n` +
        `1️⃣ โอนเงินตามข้อมูลด้านล่าง\n` +
        `2️⃣ กดปุ่ม แจ้งชำระเงิน แล้วแนบรูปสลิปในช่องนี้\n` +
        `3️⃣ หลังสลิปผ่านการตรวจ **เลขคิวจะถูกจัดสรรให้ทันที** แล้วลูกค้าทิ้งคำถามที่อยากดูดวงไว้ในช่องนี้\n` +
        `4️⃣ ${shop.momName} จะมาตอบตามคิว/ดูคำถาม แล้วปิดทิกเก็ตครับ 🙏`
    );

  const payEmbed = embedPayment(pkg, queueNo);
  const actions = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`pay_done_${pkg.id}`)
      .setLabel('🧾 แจ้งชำระเงินแล้ว')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId('pay_cancel')
      .setLabel('❌ ยกเลิก')
      .setStyle(ButtonStyle.Secondary)
  );

  await channel.send({
    content: `<@${customerUserId}> ทิกเก็ตของคุณพร้อมแล้ว ✨ (ยังไม่นับคิว รอสลิปผ่านจึงได้เลขคิว)`,
    embeds: [confirm],
  });
  await channel.send({ embeds: [payEmbed], components: [actions] });

  return channel;
}

// ─────────────────────────────────────────────────────────
//  เปิดทิกเก็ตทันทีเมื่อเลือกหมวดเสร็จ (จาก store page)
//  ยังไม่จัดเลขคิว (จัดสรรเมื่อสลิปผ่านเท่านั้น) แต่เช็คคิวเต็มไว้ล่วงหน้า
// ─────────────────────────────────────────────────────────
async function createTicketFromInteraction(interaction, pkg, topicNames = []) {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.update({
      content: '❌ ต้องใช้ในเซิร์ฟเวอร์ของร้าน',
      embeds: [],
      components: [],
    });
    return null;
  }

  // คิวเต็มวันนี้ (นับเฉพาะที่สลิปผ่านแล้ว) → แจ้งลูกค้า ไม่เปิดทิกเก็ตใหม่อีก
  if (queueIsFull()) {
    const fullEmbed = new EmbedBuilder()
      .setColor(0xdc2626)
      .setDescription(queueFullMessage);
    await interaction.update({
      content: '🧿',
      embeds: [fullEmbed],
      components: [],
    }).catch(async () => {
      await interaction.reply({ embeds: [fullEmbed], ephemeral: true });
    });
    return null;
  }

  const channel = await openTicket({
    guild,
    customerUserId: interaction.user.id,
    customerName: interaction.user.username,
    pkg,
    topicNames,
    queueNo: null, // ยังไม่ให้เลขคิว
  }).catch((err) => {
    console.error('❌ สร้างทิกเก็ตไม่สำเร็จ:', err);
    return null;
  });

  if (!channel) {
    await interaction.update({
      content: '❌ เกิดข้อผิดพลาดในการเปิดทิกเก็ต กรุณาติดต่อแม่หมอ',
      embeds: [],
      components: [],
    });
    return null;
  }

  // บันทึก flow รอสลิป (อยู่ในทิกเก็ตที่เปิด)
  flow.set(interaction.user.id, {
    step: 'await_slip',
    guildId: guild.id,
    pkgId: pkg.id,
    pkgName: pkg.name,
    pkgPrice: pkg.price,
    topicIds: [], // หัวข้อไม่ได้ส่ง id มาที่นี่ ใช้ topicNames เป็นหลัก
    topicNames,
    ticketChannelId: channel.id,
    queueNo: null, // ยังไม่จัดเลขคิว
  });

  // ปุ่มปิดทิกเก็ต (เฉพาะแม่หมอ) ไว้ในทิกเก็ต
  await channel.send({
    content: `เมื่อ ${shop.momName} ดูดวงเสร็จ จะกดปุ่มนี้เพื่อปิดทิกเก็ต 🔒`,
    components: [buildCloseButton()],
  }).catch(() => {});

  // แจ้งแม่หมอว่ามีทิกเก็ตใหม่ (รอสลิป ยังไม่นับคิว)
  if (state.sellerUserId) {
    const seller = await client.users.fetch(state.sellerUserId).catch(() => null);
    if (seller) {
      const notify = new EmbedBuilder()
        .setTitle('🎫 ทิกเก็ตใหม่ (รอสลิป ยังไม่นับคิว)')
        .setColor(0x7c3aed)
        .setDescription(
          `**ผู้ใช้:** ${interaction.user.tag}\n` +
            `**แพ็กเกจ:** ${pkg.name} (${pkg.price} ${shop.currency})\n` +
            `${topicNames?.length ? `**หัวข้อที่เลือก:** ${topicNames.join(', ')}\n` : ''}` +
            `**ทิกเก็ต:** ${channel}\n\n` +
            `⏳ คิวยังไม่ถูกนับ จะจัดเลขคิวให้เมื่อสลิปผ่านการตรวจ`
        );
      await seller.send({ embeds: [notify] }).catch(() => {});
    }
  }

  // บอกลูกค้าผ่านหน้าเดิม
  await interaction.update({
    content: `🎫 สร้างทิกเก็ตแล้ว! ดูใน ${channel} (เลขคิวจะถูกจัดสรรให้หลังสลิปผ่าน)`,
    embeds: [],
    components: [],
  }).catch(() => {});

  return channel;
}

// ─────────────────────────────────────────────────────────
//  ตรวจสอบสลิปด้วย Gemini Vision
//  ตรวจ 4 จุด: ยอดเงินตรง, เลขที่อ้างอิงไม่ซ้ำ, ชื่อ/บัญชีผู้รับตรงร้าน, วันที่เป็นปัจจุบัน
//  รับ: buffer/mime + expectedAmount (ราคาแพ็กเกจ)
//  คืน: { ok, amount, txnRef, reason }
// ─────────────────────────────────────────────────────────
const USED_SLIPS = new Set(); // กันสลิปซ้ำ (เลขอ้างอิง + hash รูปภาพ)

// hash เบาๆ สำหรับกันรูปสลิปใบเดียวกันอัปโหลดซ้ำ
function simpleHash(base64) {
  let h = 0;
  for (let i = 0; i < base64.length; i += 2) {
    h = (h * 31 + base64.charCodeAt(i)) >>> 0;
  }
  return h.toString(16);
}

// ปรับชื่อให้เทียบกันได้: เอาคำนนำหน้า (นาย/นาง/นางสาว/Mr/Mrs/Ms/Miss) และช่องว่างออก
function normalizeName(name) {
  return String(name || '')
    .replace(/^((นาย|นางสาว|นาง)|(Mr|Mrs|Ms|Miss)\.?)\s*/i, '')
    .replace(/[^ก-๙a-zA-Z]/g, '')
    .toLowerCase();
}

function localTodayStr() {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

async function verifySlipCore(base64, mime, expectedAmount) {
  if (!process.env.GEMINI_API_KEY) {
    return { ok: false, reason: '❌ บอทยังไม่ได้ตั้ง GEMINI_API_KEY ใน .env' };
  }

  const prompt =
    'คุณคือระบบตรวจสอบสลิปการโอนเงินของธนาคารไทย ' +
    'อ่านสลิปที่แนบมาแล้วตอบเป็น JSON เท่านั้น ห้ามตอบอย่างอื่น ' +
    'รูปแบบ: {"amount": ตัวเลขยอดเงิน เช่น 39, ' +
    '"date": วันที่ทำรายการในฟอร์แมต YYYY-MM-DD เช่น 2026-09-05, ' +
    '"txnRef": เลขที่อ้างอิงการโอน (Le/Ref No.) เช่น Q202409123456, ' +
    '"senderName": ชื่อผู้โอน (ชื่อผู้ส่งเงิน), ' +
    '"receiverName": ชื่อผู้รับเงิน, ' +
    '"receiverAccount": เลขบัญชีหรือเบอร์โทรผู้รับเงิน (เอาแต่ตัวเลขติดกัน ไม่เอาขีด/ช่องว่าง), ' +
    '"isSlip": true/false} ' +
    'ถ้าหากไม่ใช่สลิปการโอนเงิน ให้ตอบ {"isSlip": false}';

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${gemini.model}:generateContent?key=${process.env.GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: prompt },
              { inline_data: { mime_type: mime, data: base64 } },
            ],
          },
        ],
        generationConfig: { response_mime_type: 'application/json' },
      }),
    }
  );

  if (!res.ok) {
    console.error('❌ Gemini error:', await res.text());
    return { ok: false, reason: '❌ เรียก Gemini ไม่สำเร็จ (ลองใหม่อีกครั้ง)' };
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: '❌ อ่านสลิปไม่ได้ อ่านรูปแบบไม่ถูกต้อง' };
  }

  // เช็คว่าเป็นสลิปจริงไหม
  if (parsed.isSlip === false) {
    return { ok: false, reason: '❌ ไฟล์นี้ไม่ใช่สลิปการโอนเงิน กรุณาแนบสลิปจริง' };
  }

  const amount = Number(parsed.amount);
  const txnRef = String(parsed.txnRef || '').trim();
  const senderName = String(parsed.senderName || '').trim();
  const receiverName = String(parsed.receiverName || '').trim();
  const receiverAccount = String(parsed.receiverAccount || '').replace(/[^\d]/g, '');
  const slipDate = String(parsed.date || '').trim();

  // 1) เช็คยอดเงินตรงกับแพ็กเกจ
  if (!Number.isFinite(amount) || amount !== expectedAmount) {
    return {
      ok: false,
      reason: `❌ ยอดเงินไม่ตรงกับที่ต้องจ่าย (เจอ ${amount} บาท ต้องเป็น ${expectedAmount} บาท)`,
    };
  }

  // 2) เช็คเลขที่อ้างอิงโอน / กันสลิปซ้ำ
  if (gemini.requireRefMatch && !txnRef) {
    return { ok: false, reason: '❌ ไม่พบเลขที่อ้างอิงการโอนในสลิป' };
  }

  if (gemini.preventDuplicateSlip !== false) {
    const hash = simpleHash(base64);
    if (txnRef && USED_SLIPS.has(`ref:${txnRef}`)) {
      return { ok: false, reason: '❌ สลิปนี้ถูกใช้งานแล้ว (เลขที่อ้างอิงซ้ำ)' };
    }
    if (USED_SLIPS.has(`img:${hash}`)) {
      return { ok: false, reason: '❌ สลิปใบนี้ถูกใช้งานซ้ำแล้ว' };
    }
    if (txnRef) USED_SLIPS.add(`ref:${txnRef}`);
    USED_SLIPS.add(`img:${hash}`);
  }

  // 3) เช็คบัญชี/ชื่อผู้รับ ตรงกับร้าน (กันโอนเข้าบัญชีผิด) — ผ่านถ้าอย่างน้อยข้อใดข้อหนึ่งตรง
  //    เพราะสลิปพร้อมเพย์บางใบโชว์เฉพาะเบอร์ (บางครั้งแบบ +66) หรือโชว์เฉพาะชื่อผู้รับ
  if (gemini.requireReceiverMatch) {
    const shopAcc = String(payment.accountNumber || '').replace(/[^\d]/g, '');
    const shopPP = String(payment.promptpayNumber || '').replace(/[^\d]/g, ''); // เช่น 0886874611
    const shopPPNo0 = shopPP.replace(/^0/, ''); // 886874611
    const shopPPIntl = `66${shopPPNo0}`; // 66886874611
    const shopName = normalizeName(payment.accountName);
    let gotAcc = String(parsed.receiverAccount || '').replace(/[^\d]/g, '');
    const gotName = normalizeName(parsed.receiverName);

    // ปรับเบอร์พร้อมเพย์ในสลิปให้เป็นรูปแบบท้องถิ่น (66xxxxxxxxx -> 0xxxxxxxxx) เพื่อเทียบ
    gotAcc = gotAcc.replace(new RegExp(`^66${shopPPNo0}$`), shopPP);

    const accOk =
      (shopAcc &&
        gotAcc &&
        (gotAcc.includes(shopAcc) || shopAcc.includes(gotAcc))) ||
      (shopPP &&
        gotAcc &&
        (gotAcc.includes(shopPP) ||
          gotAcc.includes(shopPPNo0) ||
          gotAcc.includes(shopPPIntl)));

    const nameOk =
      !!shopName &&
      !!gotName &&
      (gotName.includes(shopName) || shopName.includes(gotName));

    if (!accOk && !nameOk) {
      const gotStr = parsed.receiverAccount || parsed.receiverName || 'ไม่พบรายละเอียดผู้รับ';
      return {
        ok: false,
        reason: `❌ ตรวจไม่พบว่าสลิปนี้โอนเข้าบัญชี/พร้อมเพย์ของ ${shop.name} (เจอ "${gotStr}")`,
      };
    }
  }

  // 4) เช็ควันที่ในสลิปตรงกับวันนี้ (วันเปิดทิกเก็ต)
  if (gemini.requireDateMatch) {
    const today = localTodayStr();
    if (!slipDate || slipDate !== today) {
      return {
        ok: false,
        reason: `❌ วันที่ในสลิปไม่ใช่วันนี้ (เจอ "${slipDate || 'ไม่พบวันที่'}" ต้องเป็น ${today})`,
      };
    }
  }

  return { ok: true, amount, txnRef, senderName, receiverName, slipDate };
}

// ตรวจสอบจาก buffer (ใช้กรณีโหลดก่อนลบข้อความ)
async function verifySlipBuffer(buffer, mime, expectedAmount) {
  return verifySlipCore(buffer.toString('base64'), mime || 'image/png', expectedAmount);
}

// ─────────────────────────────────────────────────────────
//  ลำดับ Flow ดูดวง (เก็บ state ระหว่างการสนทนา)
// ─────────────────────────────────────────────────────────
const flow = new Map(); // userId -> { step, pkgId, topicId }

// ─────────────────────────────────────────────────────────
//  ready: ลงทะเบียน commands
// ─────────────────────────────────────────────────────────
client.once('ready', async () => {
  console.log(`✅ ${shop.name} ออนไลน์แล้ว: ${client.user.tag}`);
  state.sellerUserId = client.application.owner
    ? client.application.owner.id
    : null;

  await loadShopData();
  state.ticketCategoryId = savedShop.ticketCategoryId;

  try {
    const cmds = [
      new SlashCommandBuilder()
        .setName('fortune')
        .setDescription('เปิดร้านดูดวง (หน้าแรก แสดงกฎ/ขั้นตอน)'),
      new SlashCommandBuilder()
        .setName('shopsend')
        .setDescription(
          '(Admin) โพสต์/รีเฟรชหน้าร้านในช่องที่กำหนดใน .env'
        ),
      new SlashCommandBuilder()
        .setName('sender')
        .setDescription('(Admin) ตั้งค่าแม่หมอ/ผู้ดูแล สำหรับยืนยันชำระเงิน')
        .addUserOption((o) =>
          o.setName('user').setDescription('เลือกแม่หมอ/ผู้ดูแล').setRequired(true)
        ),
    ];
    await client.application.commands.set(cmds);
    console.log('✅ ลงทะเบียน slash commands เรียบร้อย');
  } catch (err) {
    console.error('❌ ลงทะเบียน commands ไม่สำเร็จ:', err);
  }

  // โพสต์หน้าร้านในช่องที่กำหนด (ถ้ามี SHOP_CHANNEL_ID)
  await ensureShopInChannel(client);
});

client.on('interactionCreate', async (interaction) => {
  // ── Slash commands ──
  if (interaction.isChatInputCommand()) {
    const { commandName } = interaction;

    if (commandName === 'fortune') {
      // ถ้าเป็น Admin ให้โพสต์ในช่องที่กำหนดด้วย
      await interaction.reply(buildHomeMessage());
    }

    if (commandName === 'shopsend') {
      if (
        !interaction.memberPermissions.has(PermissionFlagsBits.Administrator)
      ) {
        return interaction.reply({
          content: '❌ ต้องมีสิทธิ์ Administrator ถึงจะใช้คำสั่งนี้ได้',
          ephemeral: true,
        });
      }

      const channelId = getShopChannelId();
      let channel = channelId
        ? interaction.guild.channels.cache.get(channelId)
        : null;

      if (!channel) {
        return interaction.reply({
          content:
            '❌ ยังไม่ได้ตั้งค่า SHOP_CHANNEL_ID ในไฟล์ .env (แล้วรีสตาร์ทบอท)',
          ephemeral: true,
        });
      }

      try {
        await postShopToChannel(channel);
        await interaction.reply({
          content: `✅ โพสต์/รีเฟรชหน้าร้านใน ${channel} เรียบร้อยแล้ว!`,
          ephemeral: true,
        });
      } catch (err) {
        console.error('❌ /shopsend ล้มเหลว:', err);
        await interaction.reply({
          content: '❌ เกิดข้อผิดพลาดในการโพสต์หน้าร้าน',
          ephemeral: true,
        });
      }
    }

    if (commandName === 'sender') {
      if (
        !interaction.memberPermissions.has(PermissionFlagsBits.Administrator)
      ) {
        return interaction.reply({
          content: '❌ ต้องมีสิทธิ์ Administrator ถึงจะใช้คำสั่งนี้ได้',
          ephemeral: true,
        });
      }
      const user = interaction.options.getUser('user');
      state.sellerUserId = user.id;
      await interaction.reply({
        content: `✅ ตั้ง ${user.tag} เป็นแม่หมอ/ผู้ดูแลแล้ว`,
        ephemeral: true,
      });
    }
  }

  // ── ปุ่มเริ่มดูดวง ──
  if (interaction.isButton() && interaction.customId === 'start_shop') {
    const embed = new EmbedBuilder()
      .setTitle('🔮 เลือกแบบที่ต้องการดู')
      .setColor(0x7c3aed)
      .setDescription('กรุณาเลือกแพ็กเกจที่ต้องการจากเมนูด้านล่าง');
    await interaction.reply({
      embeds: [embed],
      components: [buildPackageSelect()],
      ephemeral: true,
    });
  }

  // ── เลือกแพ็กเกจ ──
  if (
    interaction.isStringSelectMenu() &&
    interaction.customId === 'select_package'
  ) {
    const pkg = packages.find((p) => p.id === interaction.values[0]);
    if (!pkg) return interaction.reply({ content: '❌ ไม่พบแพ็กเกจ', ephemeral: true });

    flow.set(interaction.user.id, { step: 'package', pkgId: pkg.id });

    if (pkg.noTopic) {
      // แพ็กเกจดูพื้นดวง → เปิดทิกเก็ตทันที (ไม่ต้องเลือกหัวข้อ)
      await createTicketFromInteraction(interaction, pkg, null);
      return;
    }

    const embed = packageEmbed(pkg);
    embed.setDescription(
      `${embed.data.description}\n\nกรุณาเลือกหัวข้อที่ต้องการดู (เลือกได้สูงสุด ${pkg.questionCount} หัวข้อ ตามจำนวนคำถามของแพ็กเกจ)`
    );
    embed.addFields({
      name: '🧭 หัวข้อที่เลือกดูได้',
      value: 'เลือกจากเมนูด้านล่าง (เลือกได้หลายหัวข้อแต่ไม่เกินจำนวนคำถาม)',
    });
    await interaction.update({
      embeds: [embed],
      components: [buildTopicSelect(pkg)],
    });
  }

  // ── เลือกหัวข้อ (เลือกหลายหัวข้อได้ แต่ไม่เกินจำนวนคำถาม) ──
  if (
    interaction.isStringSelectMenu() &&
    interaction.customId === 'select_topic'
  ) {
    const chosenValues = interaction.values; // array เพราะเป็น multi-select
    const userFlow = flow.get(interaction.user.id);
    if (!userFlow || chosenValues.length === 0) {
      return interaction.reply({ content: '❌ กรุณาเริ่มใหม่', ephemeral: true });
    }

    const pkg = packages.find((p) => p.id === userFlow.pkgId);
    if (!pkg) return interaction.reply({ content: '❌ ไม่พบแพ็กเกจ', ephemeral: true });

    // ห้ามเลือกมากกว่าจำนวนคำถาม
    if (chosenValues.length > pkg.questionCount) {
      return interaction.reply({
        content: `❌ เลือกเกินจำนวนแล้ว! แพ็กเกจนี้ถามได้ ${pkg.questionCount} คำถาม เลือกได้ไม่เกิน ${pkg.questionCount} หัวข้อ`,
        ephemeral: true,
      });
    }

    const chosen = chosenValues
      .map((id) => topics.find((t) => t.id === id))
      .filter(Boolean);
    if (chosen.length !== chosenValues.length) {
      return interaction.reply({ content: '❌ มีหัวข้อที่ไม่ถูกต้อง', ephemeral: true });
    }

    const topicNames = chosen.map((t) => t.name);
    userFlow.topicIds = chosen.map((t) => t.id);
    userFlow.topicNames = topicNames;

    // เปิดทิกเก็ตทันทีเมื่อเลือกหัวข้อเสร็จ
    await createTicketFromInteraction(interaction, pkg, topicNames);
  }

  // ── ปุ่ม ยืนยันชำระ / ยกเลิก ──
  if (interaction.isButton()) {
    // ยกเลิก
    if (interaction.customId === 'pay_cancel') {
      flow.delete(interaction.user.id);
      await interaction.update({
        content: 'ยกเลิกการดูดวงแล้ว ✅',
        embeds: [],
        components: [],
      });
    }

    // แจ้งชำระเงินแล้ว → แจ้งกำหนดในทิกเก็ต ให้แนบสลิปในช่องนี้
    if (interaction.customId.startsWith('pay_done_')) {
      const pkgId = interaction.customId.replace('pay_done_', '');
      const pkg = packages.find((p) => p.id === pkgId);
      const userFlow = flow.get(interaction.user.id);

      if (!pkg) {
        return interaction.reply({ content: '❌ ไม่พบแพ็กเกจ', ephemeral: true });
      }

      // อัปเดต flow ให้รอสลิปในทิกเก็ตนี้
      flow.set(interaction.user.id, {
        step: 'await_slip',
        guildId: interaction.guild?.id ?? null,
        pkgId: pkg.id,
        pkgName: pkg.name,
        pkgPrice: pkg.price,
        topicIds: userFlow?.topicIds ?? null,
        topicNames: userFlow?.topicNames ?? [],
        ticketChannelId: interaction.channel.id,
        queueNo: userFlow?.queueNo ?? null,
      });

      const waitSlip = new EmbedBuilder()
        .setTitle('🧾 แนบสลิปการโอนเงินในทิกเก็ตนี้')
        .setColor(0xf59e0b)
        .setDescription(
          `กรุณาโอนเงิน **${pkg.price} ${shop.currency}** ตามข้อมูลด้านบน แล้ว**แนบรูปสลิปในช่องนี้**\n\n` +
            `บอทจะตรวจสอบยอดเงิน + เลขที่อ้างอิงการโอนให้อัตโนมัติ (ยอดต้องตรง: **${pkg.price} บาท**)\n\n` +
            `🔒 ช่องนี้เป็นทิกเก็ตส่วนตัว มีเพียงคุณ บอท และแม่หมอเห็นเท่านั้น และสลิปจะถูกลบหลังตรวจเสร็จ`
        );

      await interaction.update({
        embeds: [waitSlip],
        components: [],
      });
    }

    // ── ปุ่มปิดทิกเก็ต (เฉพาะแม่หมอ) ──
    if (interaction.customId === 'close_ticket') {
      const isSeller = interaction.user.id === state.sellerUserId;
      const isAdmin = interaction.memberPermissions?.has(
        PermissionFlagsBits.Administrator
      );

      if (!isSeller && !isAdmin) {
        return interaction.reply({
          content: '❌ เฉพาะแม่หมอ/ผู้ดูแลเท่านั้นที่ปิดทิกเก็ตได้',
          ephemeral: true,
        });
      }

      await interaction.reply({
        content: '🔒 กำลังปิดทิกเก็ต... ขอบคุณที่ใช้บริการดูดวงครับ 🙏',
        ephemeral: false,
      });

      // ลบ flow ที่ค้างของลูกค้าออกจากทิกเก็ตนี้
      for (const [key, val] of flow) {
        if (val.ticketChannelId === interaction.channel.id) flow.delete(key);
      }

      // ลบชื่อทิกเก็ตและตั้งเป็นปิดแล้ว 1 นาที แล้วลบช่อง
      const channel = interaction.channel;
      setTimeout(async () => {
        await channel.delete('ปิดทิกเก็ตหลังดูดวงเสร็จ').catch(() => {});
      }, 60_000).unref?.();
    }
  }
});

// ────── อ่านสลิปที่ลูกค้าแนบในทิกเก็ตของตัวเอง ──────
client.on('messageCreate', async (message) => {
  if (message.author.bot) return;

  const userFlow = flow.get(message.author.id);
  if (!userFlow || userFlow.step !== 'await_slip') return;

  // ต้องอยู่ในทิกเก็ตของตัวเองเท่านั้น
  if (userFlow.ticketChannelId !== message.channel.id) return;

  const attachment = message.attachments.first();
  if (!attachment) {
    await message
      .reply('⚠️ กรุณาแนบรูปสลิป (ข้อความพร้อมแนบรูปภาพ) ในช่องนี้')
      .catch(() => {});
    return;
  }

  // กันรอซ้ำ (ระหว่างกำลังตรวจ)
  if (userFlow.checking) return;
  userFlow.checking = true;

  try {
    const pkg = packages.find((p) => p.id === userFlow.pkgId);
    if (!pkg) {
      flow.delete(message.author.id);
      return;
    }

    // ในทิกเก็ต (ส่วนตัว) → โหลด buffer แล้วลบข้อความสลิปหลังตรวจเสร็จ (ภายใน 10 วิ)
    const imgRes = await fetch(attachment.url).catch(() => null);
    if (!imgRes) {
      userFlow.checking = false;
      await message
        .reply('❌ ไม่สามารถโหลดสลิปได้ กรุณาลองแนบใหม่')
        .catch(() => {});
      return;
    }
    const buf = Buffer.from(await imgRes.arrayBuffer());
    const mime = imgRes.headers.get('content-type') || 'image/png';

    const result = await verifySlipBuffer(buf, mime, pkg.price);

    // ลบข้อความสลิปออกจากทิกเก็ตทันที หลังตรวจเสร็จ (ภายใน 10 วิ)
    setTimeout(() => {
      message.delete().catch(() => {});
    }, 10_000);

    if (!result.ok) {
      userFlow.checking = false;
      const fail = new EmbedBuilder()
        .setTitle('❌ ตรวจสอบสลิปไม่ผ่าน')
        .setColor(0xdc2626)
        .setDescription(
          `${result.reason}\n\n` +
            `กรุณาแนบสลิปใหม่ หรือติดต่อแม่หมอโดยตรง`
        );
      await message.reply({ embeds: [fail] }).catch(() => {});
      return;
    }

    // ── สลิปผ่าน → จัดสรรเลขคิวทันที (นับเฉพาะคิวที่ชำระผ่านจริง) ──
    const q = await queueTicket();

    // คิวเต็มแล้วในระหว่างที่รอสลิป (มีคนผ่านครบแล้ว) → แจ้งแม่หมอจัดการ กรณีหายาก
    if (q.full) {
      const overflow = new EmbedBuilder()
        .setTitle('⚠️ สลิปผ่าน แต่คิววันนี้เต็มแล้ว')
        .setColor(0xdc2626)
        .setDescription(
          `💰 ยอดเงิน: **${result.amount} บาท** ถูกต้อง\n\n` +
            `ขออภัย วันนี้รับคิวครบ ${shop.maxQueue} คิวแล้ว แต่ชำระเงินมาแล้ว\n` +
            `**กรุณารอ ${shop.momName} ติดต่อกลับเพื่อจัดการ (ยืนยันคิว/คืนเงิน)** 🙏`
        );
      await message.reply({ embeds: [overflow] }).catch(() => {});

      if (state.sellerUserId) {
        const seller = await client.users.fetch(state.sellerUserId).catch(() => null);
        if (seller) {
          await seller
            .send(
              `⚠️ **คิวเต็ม แต่มีสลิปผ่านมาแล้ว**\n\nผู้ใช้: ${message.author.tag}\n` +
                `แพ็กเกจ: ${pkg.name} (${pkg.price} ${shop.currency})\n` +
                `ยอด: ${result.amount} บาท (Ref ${result.txnRef})\nทิกเก็ต: ${message.channel}\n\n` +
                'กรุณาติดต่อลูกค้าเพื่อจัดการด้วยตัวเอง'
            )
            .catch(() => {});
        }
      }
      return;
    }

    // เปลี่ยนชื่อช่องให้มีเลขคิว (คิวX-ชื่อ)
    await message.channel
      .setName(`คิว${q.queueNo}-${message.author.username.replace(/[^\w-]/g, '')}`)
      .catch(() => {});

    // ผ่าน → แจ้งลูกค้าว่าทิกเก็ตพร้อมทิ้งคำถามแล้ว (ลบ flow หลังได้เลขคิวครบถ้วน)
    const queueNo = q.queueNo;
    flow.delete(message.author.id);

    const topicLine =
      userFlow.topicNames?.length
        ? `**หัวข้อที่เลือก:** ${userFlow.topicNames.join(', ')}\n`
        : '';

    const done = new EmbedBuilder()
      .setTitle(`✅ สลิปผ่านการตรวจสอบแล้ว! (คิวที่ #${queueNo})`)
      .setColor(0x16a34a)
      .setDescription(
        `💰 ยอดเงิน: **${result.amount} บาท** ถูกต้อง\n` +
          `🔖 เลขที่อ้างอิง: \`${result.txnRef}\`\n\n` +
          `**แพ็กเกจ:** ${pkg.name} (${pkg.price} ${shop.currency})\n` +
          topicLine +
          `**คิวที่:** #${queueNo}\n\n` +
          `📝 กรุณาทิ้งคำถามที่อยากดูดวงไว้ในช่องนี้ ${shop.momName} จะมาตอบตามคิว ✨\n` +
          `🔒 สลิปของคุณถูกลบออกจากช่องนี้แล้ว (ลบภายใน 10 วิ หลังตรวจผ่าน)`
      )
      .setFooter({ text: `คิว #${queueNo}` });

    await message.reply({ embeds: [done] }).catch(() => {});

    // แจ้งแม่หมอ (เฉพาะผู้ดูแลเท่านั้นที่เห็นรายละเอียด)
    if (state.sellerUserId) {
      const seller = await client.users.fetch(state.sellerUserId).catch(() => null);
      if (seller) {
        const notify = new EmbedBuilder()
          .setTitle(`🛒 ออเดอร์ผ่านสลิปแล้ว (คิว #${queueNo})`)
          .setColor(0x16a34a)
          .setDescription(
            `**ผู้ใช้:** ${message.author.tag}\n` +
              `**แพ็กเกจ:** ${pkg.name} (${pkg.price} ${shop.currency})\n` +
              topicLine +
              `**ยอดที่โอน:** ${result.amount} บาท\n` +
              `**เลขอ้างอิง:** \`${result.txnRef}\`\n` +
              `**ทิกเก็ต:** ${message.channel}\n\n` +
              `✅ สลิปตรวจผ่านโดยอัตโนมัติ รอลูกค้าทิ้งคำถาม`
          );
        await seller.send({ embeds: [notify] }).catch(() => {});
      }
    }
  } catch (err) {
    console.error('❌ ตรวจสอบสลิปผิดพลาด:', err);
    userFlow.checking = false;
    await message
      .reply('❌ เกิดข้อผิดพลาดในการตรวจสอบสลิป กรุณาลองใหม่อีกครั้ง')
      .catch(() => {});
  }
});

// ─────────────────────────────────────────────────────────
//  Global error handlers — กันบอทหลุดแบบเงียบๆ/crash โดยไม่รู้สาเหตุ
// ─────────────────────────────────────────────────────────
process.on('unhandledRejection', (reason) => {
  console.error('⚠️ unhandledRejection:', reason instanceof Error ? reason.stack : reason);
});

process.on('uncaughtException', (err) => {
  console.error('⚠️ uncaughtException:', err instanceof Error ? err.stack : err);
});

// ─────────────────────────────────────────────────────────
//  Watchdog: เช็คทุก 30 วิ ว่าบอทยังเชื่อมอยู่ไหม ถ้าหลุดให้ login ใหม่เอง
// ─────────────────────────────────────────────────────────
let reconnecting = false;

client.on('error', (err) => {
  console.error('⚠️ client error:', err.message);
});

client.on('invalidated', () => {
  console.warn('⚠️ เซสชันถูกยกเลิก (token เปลี่ยน/รีเฟรช) — กำลัง reconnect...');
});

async function reconnectBot() {
  if (reconnecting || client.isReady()) return;
  reconnecting = true;
  console.warn('🔄 ตรวจพบบอทหลุดการเชื่อมต่อ กำลัง login ใหม่...');
  try {
    await client.destroy().catch(() => {});
  } catch {
    // destroy อาจทิ้ง exception ได้ ให้ข้าม
  }
  try {
    await client.login(process.env.DISCORD_TOKEN);
    console.log('✅ reconnect สำเร็จแล้ว, บอทกลับมาออนไลน์แล้วครับ');
  } catch (err) {
    console.error('❌ reconnect ไม่สำเร็จ:', err.message);
  } finally {
    reconnecting = false;
  }
}

setInterval(reconnectBot, 30_000);

// ─────────────────────────────────────────────────────────
//  บูตบอท (ห่อ try/catch กัน login crash)
// ─────────────────────────────────────────────────────────
(async () => {
  try {
    await client.login(process.env.DISCORD_TOKEN);
  } catch (err) {
    console.error('❌ login ล้มเหลว:', err.message);
    // รอ 10 วิ แล้วลองใหม่ (เรียก encore ผ่าน watchdog เองแต่ก็เผื่อไว้ตรงนี้)
    setTimeout(() => reconnectBot(), 10_000);
  }
})();
