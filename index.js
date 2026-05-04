/**
 * Zakon Asistan — Gelişmiş Discord Botu
 *
 * Özellikler:
 *  1. Yapay Zeka Sohbeti (etiketleme veya "!" öneki ile)
 *  2. Otomatik Soru-Cevap Sistemi (kurallar, roller, kanallar)
 *  3. Akıllı Kanal Yönlendirme
 *  4. Karşılama Sistemi
 *  5. /ai Moderasyon Komutu (doğal dil → önizleme → EVET ile onay)
 *  6. Kayıt Sistemi (#zakon-loglari)
 *  7. Güvenlik: izin kontrolü, bekleme süresi, hata yönetimi
 *  8. Çok dilli yanıt + kısa süreli sohbet hafızası
 */

const {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionsBitField,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
} = require("discord.js");
const OpenAI = require("openai");

// ---------------------------------------------------------------------------
// Yapılandırma
// ---------------------------------------------------------------------------
const DISCORD_TOKEN = process.env.DISCORD_BOT_TOKEN;
const OPENAI_API_KEY =
  process.env.OPENAI_API_KEY || process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
const OPENAI_BASE_URL = process.env.AI_INTEGRATIONS_OPENAI_BASE_URL;

if (!DISCORD_TOKEN) {
  console.error("[KRİTİK] DISCORD_BOT_TOKEN tanımlı değil.");
  process.exit(1);
}
if (!OPENAI_API_KEY) {
  console.error("[KRİTİK] OPENAI_API_KEY tanımlı değil.");
  process.exit(1);
}

const PREFIX = "!";
const LOG_CHANNEL_NAME = "zakon-loglari";
const WELCOME_CHANNEL_HINTS = ["hosgeldin", "hoşgeldin", "karsilama", "karşılama", "genel", "welcome", "general"];
const COOLDOWN_MS = 4000;
const MEMORY_LIMIT = 8; // kullanıcı başına son N alışverişi hatırla
const AI_MODEL = "gpt-5.4";

// ---------------------------------------------------------------------------
// OpenAI istemcisi
// ---------------------------------------------------------------------------
const openai = new OpenAI({
  apiKey: OPENAI_API_KEY,
  ...(OPENAI_BASE_URL ? { baseURL: OPENAI_BASE_URL } : {}),
});

// ---------------------------------------------------------------------------
// Discord istemcisi
// ---------------------------------------------------------------------------
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
  ],
  partials: [Partials.Channel, Partials.GuildMember],
});

// ---------------------------------------------------------------------------
// Bellek içi durum
// ---------------------------------------------------------------------------
const cooldowns = new Map();          // kullanıcıId -> zaman damgası
const conversations = new Map();      // kullanıcıId -> [{role, content}, ...]
const pendingActions = new Map();     // kullanıcıId -> { plan, expiresAt }
const faqStats = new Map();           // soru anahtarı -> sayaç

// ---------------------------------------------------------------------------
// Otomatik S-C bilgi tabanı (genişletilebilir)
// ---------------------------------------------------------------------------
const FAQS = [
  {
    key: "kurallar",
    patterns: [/\bkural(lar)?\b/i, /\brules?\b/i, /\bقوانين\b/],
    answer:
      "Sunucu kurallarını **#kurallar** kanalında bulabilirsin. Lütfen dikkatlice oku — kuralları ihlal etmek uyarı veya yasaklamaya yol açabilir.",
  },
  {
    key: "roller",
    patterns: [/\brol(ler)?\b/i, /\bnasıl.*rol/i, /\broles?\b/i],
    answer:
      "Rol almak için **#roller** (veya **#rol-al**) kanalına git ve istediğin role tıkla / tepki ver.",
  },
  {
    key: "kanallar",
    patterns: [/\bkanal(lar)?\b/i, /\bnereye.*yaz/i, /\bchannels?\b/i],
    answer:
      "Her kanalın belirli bir amacı var — kanal başlığını oku. Sohbet için **#genel**, yardım için **#destek**, duyurular için **#duyurular** kanallarını kullanabilirsin.",
  },
  {
    key: "destek",
    patterns: [/\byardım\b/i, /\bdestek\b/i, /\bsorun\b/i, /\bhata\b/i, /\bhelp\b/i, /\bsupport\b/i],
    answer:
      "Yardıma mı ihtiyacın var? Lütfen **#destek** kanalında bir başlık aç, en kısa sürede bir moderatör seninle ilgilenecektir.",
  },
  {
    key: "davet",
    patterns: [/\bdavet\b/i, /\barkadaş.*çağır/i, /\binvite\b/i],
    answer:
      "Arkadaşlarını **#hosgeldin** kanalında sabitlenmiş olan resmi davet bağlantısı ile davet edebilirsin.",
  },
];

// ---------------------------------------------------------------------------
// Akıllı yönlendirme (anahtar kelime → önerilen kanal)
// ---------------------------------------------------------------------------
const REDIRECTS = [
  { keywords: [/\bhata\b/i, /\bbug\b/i, /\bçökme\b/i, /\bçalışmıyor\b/i, /\bsorun\b/i], channel: "destek" },
  { keywords: [/\btanış|tanışma|yeni geldim|yeniyim\b/i, /\bintroduce|introduction\b/i], channel: "tanisma" },
  { keywords: [/\böneri|fikir\b/i, /\bsuggest|suggestion|idea\b/i], channel: "oneriler" },
  { keywords: [/\bmeme\b/i, /\bcaps\b/i, /\bkomik\b/i], channel: "memeler" },
  { keywords: [/\bkonu dışı|off[- ]?topic|random\b/i], channel: "sohbet" },
];

// ---------------------------------------------------------------------------
// Yardımcı fonksiyonlar
// ---------------------------------------------------------------------------
function now() {
  return Date.now();
}

function onCooldown(userId) {
  const last = cooldowns.get(userId) || 0;
  if (now() - last < COOLDOWN_MS) return true;
  cooldowns.set(userId, now());
  return false;
}

function rememberMessage(userId, role, content) {
  const arr = conversations.get(userId) || [];
  arr.push({ role, content });
  while (arr.length > MEMORY_LIMIT * 2) arr.shift();
  conversations.set(userId, arr);
}

function getMemory(userId) {
  return conversations.get(userId) || [];
}

async function getLogChannel(guild) {
  if (!guild) return null;
  let channel = guild.channels.cache.find(
    (c) => c.name === LOG_CHANNEL_NAME && c.type === ChannelType.GuildText,
  );
  if (channel) return channel;
  // İzin varsa otomatik oluştur
  if (guild.members.me?.permissions.has(PermissionsBitField.Flags.ManageChannels)) {
    try {
      channel = await guild.channels.create({
        name: LOG_CHANNEL_NAME,
        type: ChannelType.GuildText,
        topic: "Zakon Asistan moderasyon ve eylem kayıtları",
        permissionOverwrites: [
          {
            id: guild.roles.everyone.id,
            deny: [PermissionsBitField.Flags.ViewChannel],
          },
        ],
      });
      return channel;
    } catch (err) {
      console.error("[LOG] Kayıt kanalı oluşturulamadı:", err.message);
    }
  }
  return null;
}

async function logAction(guild, title, description, color = 0x5865f2) {
  try {
    const ch = await getLogChannel(guild);
    if (!ch) return;
    const embed = new EmbedBuilder()
      .setTitle(title)
      .setDescription(description.slice(0, 4000))
      .setColor(color)
      .setTimestamp(new Date());
    await ch.send({ embeds: [embed] });
  } catch (err) {
    console.error("[LOG] Kayıt gönderilemedi:", err.message);
  }
}

function findChannelByHint(guild, hints) {
  const list = Array.isArray(hints) ? hints : [hints];
  for (const hint of list) {
    const ch = guild.channels.cache.find(
      (c) =>
        c.type === ChannelType.GuildText &&
        c.name.toLowerCase().includes(hint.toLowerCase()),
    );
    if (ch) return ch;
  }
  return null;
}

function isAdmin(member) {
  if (!member) return false;
  return (
    member.permissions.has(PermissionsBitField.Flags.Administrator) ||
    member.permissions.has(PermissionsBitField.Flags.ManageGuild)
  );
}

// ---------------------------------------------------------------------------
// YZ: sohbet yanıtı
// ---------------------------------------------------------------------------
async function aiChat(userId, userName, prompt) {
  const memory = getMemory(userId);
  const messages = [
    {
      role: "system",
      content:
        "Sen Zakon Asistan'sın — samimi, yardımsever ve özlü bir Discord yardımcısı. " +
        "Kullanıcının yazdığı dili otomatik algıla ve HER ZAMAN aynı dilde yanıt ver " +
        "(kullanıcı Türkçe yazıyorsa Türkçe, İngilizce yazıyorsa İngilizce vb.). " +
        "Cevapların kısa ve net olsun (1500 karakterin altında). " +
        "Sunucuya özel bilmediğin şeyler sorulursa kullanıcıya bir moderatöre danışmasını öner.",
    },
    ...memory,
    { role: "user", content: `${userName}: ${prompt}` },
  ];

  const completion = await openai.chat.completions.create({
    model: AI_MODEL,
    max_completion_tokens: 800,
    messages,
  });

  const reply =
    completion.choices?.[0]?.message?.content?.trim() ||
    "Üzgünüm, şu an bir cevap düşünemedim.";

  rememberMessage(userId, "user", prompt);
  rememberMessage(userId, "assistant", reply);
  return reply;
}

// ---------------------------------------------------------------------------
// YZ: doğal dildeki moderasyon komutunu yapılandırılmış plana çevir
// ---------------------------------------------------------------------------
async function aiInterpretCommand(naturalCommand) {
  const system = `Doğal dildeki Discord moderasyon isteklerini tek bir JSON eyleme çevirirsin.
İzin verilen eylem türleri:
  - "ban":            { "type": "ban", "target": "<userMention|userId|kullaniciAdi>", "reason": "<metin>" }
  - "kick":           { "type": "kick", "target": "<userMention|userId|kullaniciAdi>", "reason": "<metin>" }
  - "timeout":        { "type": "timeout", "target": "<userMention|userId|kullaniciAdi>", "minutes": <sayi>, "reason": "<metin>" }
  - "create_channel": { "type": "create_channel", "name": "<kanal-adi>", "channelType": "text|voice", "category": "<opsiyonel>" }
  - "delete_channel": { "type": "delete_channel", "name": "<kanal-adi>" }
  - "create_role":    { "type": "create_role", "name": "<rol-adi>", "color": "<hex|null>" }
  - "delete_role":    { "type": "delete_role", "name": "<rol-adi>" }
  - "assign_role":    { "type": "assign_role", "target": "<userMention|userId|kullaniciAdi>", "role": "<rol-adi>" }
  - "remove_role":    { "type": "remove_role", "target": "<userMention|userId|kullaniciAdi>", "role": "<rol-adi>" }
  - "purge":          { "type": "purge", "channel": "<kanal-adi|current>", "count": <1-100> }
  - "unknown":        { "type": "unknown", "explanation": "<neden>" }
Cevabın yalnızca tek bir JSON nesnesi olsun, markdown veya açıklama yazma.`;

  const completion = await openai.chat.completions.create({
    model: AI_MODEL,
    max_completion_tokens: 400,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: system },
      { role: "user", content: naturalCommand },
    ],
  });

  const raw = completion.choices?.[0]?.message?.content || "{}";
  try {
    return JSON.parse(raw);
  } catch {
    return { type: "unknown", explanation: "YZ yanıtı çözümlenemedi." };
  }
}

// ---------------------------------------------------------------------------
// Bir hedef kullanıcı/rol/kanal adını sunucudan çöz
// ---------------------------------------------------------------------------
async function resolveMember(guild, target) {
  if (!target) return null;
  const cleaned = String(target).replace(/[<@!>]/g, "").trim();

  // ID ile dene
  if (/^\d{15,}$/.test(cleaned)) {
    try {
      return await guild.members.fetch(cleaned);
    } catch { /* yoksay */ }
  }

  // Kullanıcı adı / görünen ad ile dene (büyük/küçük harf duyarsız)
  const lower = cleaned.toLowerCase();
  const all = await guild.members.fetch().catch(() => null);
  if (!all) return null;
  return (
    all.find(
      (m) =>
        m.user.username.toLowerCase() === lower ||
        m.displayName.toLowerCase() === lower,
    ) ||
    all.find(
      (m) =>
        m.user.username.toLowerCase().includes(lower) ||
        m.displayName.toLowerCase().includes(lower),
    ) ||
    null
  );
}

function resolveChannel(guild, name) {
  if (!name) return null;
  const cleaned = String(name).replace(/[<#>]/g, "").toLowerCase().trim();
  return (
    guild.channels.cache.find((c) => c.id === cleaned) ||
    guild.channels.cache.find((c) => c.name.toLowerCase() === cleaned) ||
    guild.channels.cache.find((c) => c.name.toLowerCase().includes(cleaned)) ||
    null
  );
}

function resolveRole(guild, name) {
  if (!name) return null;
  const cleaned = String(name).replace(/[<@&>]/g, "").toLowerCase().trim();
  return (
    guild.roles.cache.find((r) => r.id === cleaned) ||
    guild.roles.cache.find((r) => r.name.toLowerCase() === cleaned) ||
    guild.roles.cache.find((r) => r.name.toLowerCase().includes(cleaned)) ||
    null
  );
}

function describePlan(plan) {
  switch (plan.type) {
    case "ban":
      return `**Yasakla** \`${plan.target}\` — sebep: _${plan.reason || "belirtilmedi"}_`;
    case "kick":
      return `**At (kick)** \`${plan.target}\` — sebep: _${plan.reason || "belirtilmedi"}_`;
    case "timeout":
      return `**Susturma** \`${plan.target}\` — **${plan.minutes} dk** — sebep: _${plan.reason || "belirtilmedi"}_`;
    case "create_channel":
      return `**${plan.channelType === "voice" ? "Sesli" : "Yazılı"} kanal oluştur** \`#${plan.name}\`${plan.category ? ` (kategori: **${plan.category}**)` : ""}`;
    case "delete_channel":
      return `**Kanal sil** \`#${plan.name}\``;
    case "create_role":
      return `**Rol oluştur** \`${plan.name}\`${plan.color ? ` (renk: ${plan.color})` : ""}`;
    case "delete_role":
      return `**Rol sil** \`${plan.name}\``;
    case "assign_role":
      return `**Rol ver:** \`${plan.role}\` → \`${plan.target}\``;
    case "remove_role":
      return `**Rol al:** \`${plan.role}\` ← \`${plan.target}\``;
    case "purge":
      return `**${plan.count} mesaj sil** \`#${plan.channel}\` kanalında`;
    case "unknown":
      return `**Bilinmeyen eylem** — ${plan.explanation || "Komut yorumlanamadı."}`;
    default:
      return `**Desteklenmeyen eylem**: ${plan.type}`;
  }
}

// ---------------------------------------------------------------------------
// Onaylanmış planı uygula
// ---------------------------------------------------------------------------
async function executePlan(plan, interactionOrMessage) {
  const guild = interactionOrMessage.guild;
  if (!guild) throw new Error("Bu eylem bir sunucuda çalıştırılmalı.");

  switch (plan.type) {
    case "ban": {
      const m = await resolveMember(guild, plan.target);
      if (!m) throw new Error(`Kullanıcı bulunamadı: ${plan.target}`);
      await m.ban({ reason: plan.reason || "Sebep belirtilmedi" });
      return `**${m.user.tag}** yasaklandı.`;
    }
    case "kick": {
      const m = await resolveMember(guild, plan.target);
      if (!m) throw new Error(`Kullanıcı bulunamadı: ${plan.target}`);
      await m.kick(plan.reason || "Sebep belirtilmedi");
      return `**${m.user.tag}** sunucudan atıldı.`;
    }
    case "timeout": {
      const m = await resolveMember(guild, plan.target);
      if (!m) throw new Error(`Kullanıcı bulunamadı: ${plan.target}`);
      const minutes = Math.max(1, Math.min(40320, Number(plan.minutes) || 5));
      await m.timeout(minutes * 60 * 1000, plan.reason || "Sebep belirtilmedi");
      return `**${m.user.tag}**, ${minutes} dk susturuldu.`;
    }
    case "create_channel": {
      const type =
        (plan.channelType || "text").toLowerCase() === "voice"
          ? ChannelType.GuildVoice
          : ChannelType.GuildText;
      const created = await guild.channels.create({
        name: plan.name,
        type,
      });
      return `**${created.name}** kanalı oluşturuldu.`;
    }
    case "delete_channel": {
      const ch = resolveChannel(guild, plan.name);
      if (!ch) throw new Error(`Kanal bulunamadı: ${plan.name}`);
      await ch.delete("/ai üzerinden silindi");
      return `**${ch.name}** kanalı silindi.`;
    }
    case "create_role": {
      const created = await guild.roles.create({
        name: plan.name,
        color: plan.color || undefined,
        reason: "/ai üzerinden oluşturuldu",
      });
      return `**${created.name}** rolü oluşturuldu.`;
    }
    case "delete_role": {
      const r = resolveRole(guild, plan.name);
      if (!r) throw new Error(`Rol bulunamadı: ${plan.name}`);
      await r.delete("/ai üzerinden silindi");
      return `**${plan.name}** rolü silindi.`;
    }
    case "assign_role": {
      const m = await resolveMember(guild, plan.target);
      const r = resolveRole(guild, plan.role);
      if (!m) throw new Error(`Kullanıcı bulunamadı: ${plan.target}`);
      if (!r) throw new Error(`Rol bulunamadı: ${plan.role}`);
      await m.roles.add(r, "/ai üzerinden atandı");
      return `**${r.name}** rolü **${m.user.tag}** kullanıcısına verildi.`;
    }
    case "remove_role": {
      const m = await resolveMember(guild, plan.target);
      const r = resolveRole(guild, plan.role);
      if (!m) throw new Error(`Kullanıcı bulunamadı: ${plan.target}`);
      if (!r) throw new Error(`Rol bulunamadı: ${plan.role}`);
      await m.roles.remove(r, "/ai üzerinden alındı");
      return `**${r.name}** rolü **${m.user.tag}** kullanıcısından alındı.`;
    }
    case "purge": {
      const targetName =
        plan.channel === "current"
          ? interactionOrMessage.channel?.name
          : plan.channel;
      const ch = resolveChannel(guild, targetName);
      if (!ch || !ch.isTextBased())
        throw new Error(`Yazılı kanal bulunamadı: ${plan.channel}`);
      const count = Math.max(1, Math.min(100, Number(plan.count) || 10));
      const deleted = await ch.bulkDelete(count, true);
      return `**#${ch.name}** kanalında ${deleted.size} mesaj silindi.`;
    }
    default:
      throw new Error(`Bu eylem çalıştırılamıyor: ${plan.type}`);
  }
}

// ---------------------------------------------------------------------------
// Eğik çizgi (slash) komutları
// ---------------------------------------------------------------------------
const slashCommands = [
  new SlashCommandBuilder()
    .setName("ai")
    .setDescription("Doğal dil ile bir moderasyon eylemi çalıştır")
    .addStringOption((o) =>
      o
        .setName("komut")
        .setDescription('örn. "@spamci kullanıcısını yasakla" veya "kurallar adında bir kanal oluştur"')
        .setRequired(true),
    ),
  new SlashCommandBuilder()
    .setName("sor")
    .setDescription("Zakon Asistan'a bir soru sor (YZ)")
    .addStringOption((o) =>
      o.setName("soru").setDescription("Sorun").setRequired(true),
    ),
  new SlashCommandBuilder()
    .setName("sc-istatistik")
    .setDescription("Botun en çok cevapladığı soruları gör"),
].map((c) => c.toJSON());

async function registerSlashCommands() {
  const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(client.user.id), {
    body: slashCommands,
  });
  console.log("[BAŞLATMA] Slash komutlar kaydedildi.");
}

// ---------------------------------------------------------------------------
// Olay: hazır
// ---------------------------------------------------------------------------
client.once(Events.ClientReady, async (c) => {
  console.log(`[HAZIR] Giriş yapıldı: ${c.user.tag} (id: ${c.user.id})`);
  try {
    await registerSlashCommands();
  } catch (err) {
    console.error("[BAŞLATMA] Slash komutlar kaydedilemedi:", err.message);
  }
  client.user.setPresence({
    activities: [{ name: "Zakon Asistan • beni etiketle!" }],
    status: "online",
  });
});

// ---------------------------------------------------------------------------
// Olay: guildMemberAdd → Karşılama
// ---------------------------------------------------------------------------
client.on(Events.GuildMemberAdd, async (member) => {
  try {
    const ch = findChannelByHint(member.guild, WELCOME_CHANNEL_HINTS);
    if (!ch) return;
    const embed = new EmbedBuilder()
      .setTitle(`Hoş geldin, ${member.user.username}!`)
      .setDescription(
        [
          `Selam <@${member.id}>, **${member.guild.name}** sunucusuna hoş geldin! 🎉`,
          "",
          "Başlamak için:",
          "• **#kurallar** kanalındaki kuralları oku",
          "• **#roller** kanalından rolünü seç",
          "• **#tanisma** veya **#genel** kanalında selam ver",
          "",
          "Yardıma ihtiyacın olursa beni etiketle ya da `/sor` komutunu kullan, elimden geleni yaparım.",
        ].join("\n"),
      )
      .setColor(0x57f287)
      .setThumbnail(member.user.displayAvatarURL());
    await ch.send({ embeds: [embed] });
    await logAction(
      member.guild,
      "Üye katıldı",
      `${member.user.tag} (\`${member.id}\`) sunucuya katıldı.`,
      0x57f287,
    );
  } catch (err) {
    console.error("[KARŞILAMA] Hata:", err.message);
  }
});

// ---------------------------------------------------------------------------
// Olay: messageCreate
// ---------------------------------------------------------------------------
client.on(Events.MessageCreate, async (message) => {
  try {
    if (message.author.bot || !message.guild) return;

    const content = message.content.trim();
    if (!content) return;

    // ---- Bekleyen moderasyon onayı var mı? ----
    const pending = pendingActions.get(message.author.id);
    if (pending && now() < pending.expiresAt) {
      const upper = content.toUpperCase().replace(/İ/g, "I");
      if (upper === "EVET" || upper === "YES") {
        pendingActions.delete(message.author.id);
        if (!isAdmin(message.member)) {
          return message.reply("Moderasyon eylemlerini yalnızca yöneticiler onaylayabilir.");
        }
        try {
          const result = await executePlan(pending.plan, message);
          await message.reply(`Tamamdır. ${result}`);
          await logAction(
            message.guild,
            "YZ moderasyonu uygulandı",
            `**Kim:** ${message.author.tag}\n**Eylem:** ${describePlan(pending.plan)}\n**Sonuç:** ${result}`,
            0xfee75c,
          );
        } catch (err) {
          await message.reply(`Eylem çalıştırılamadı: ${err.message}`);
          await logAction(
            message.guild,
            "YZ moderasyonu başarısız",
            `**Kim:** ${message.author.tag}\n**Eylem:** ${describePlan(pending.plan)}\n**Hata:** ${err.message}`,
            0xed4245,
          );
        }
        return;
      }
      if (upper === "HAYIR" || upper === "IPTAL" || upper === "NO" || upper === "CANCEL") {
        pendingActions.delete(message.author.id);
        return message.reply("İptal edildi.");
      }
    }

    // ---- YZ sohbeti: etiketleme veya "!" öneki ----
    const mentioned = message.mentions.users.has(client.user.id);
    const hasPrefix = content.startsWith(PREFIX);
    if (mentioned || hasPrefix) {
      if (onCooldown(message.author.id)) {
        return message.reply("⏳ Lütfen biraz bekle.");
      }
      const prompt = content
        .replace(new RegExp(`<@!?${client.user.id}>`, "g"), "")
        .replace(/^!/, "")
        .trim();
      if (!prompt) {
        return message.reply("Selam! Bana her şeyi sorabilirsin 🙂");
      }
      await message.channel.sendTyping();
      try {
        const reply = await aiChat(
          message.author.id,
          message.member?.displayName || message.author.username,
          prompt,
        );
        await message.reply(reply.slice(0, 1900));
      } catch (err) {
        console.error("[YZ SOHBET] hata:", err);
        await message.reply("Üzgünüm, YZ ile bağlantıda bir sorun oldu.");
      }
      return;
    }

    // ---- Otomatik S-C ----
    for (const faq of FAQS) {
      if (faq.patterns.some((p) => p.test(content))) {
        faqStats.set(faq.key, (faqStats.get(faq.key) || 0) + 1);
        await message.reply(faq.answer);
        return;
      }
    }

    // ---- Akıllı yönlendirme ----
    const channelName = message.channel.name?.toLowerCase() || "";
    for (const rule of REDIRECTS) {
      if (rule.keywords.some((k) => k.test(content))) {
        if (!channelName.includes(rule.channel)) {
          const target = findChannelByHint(message.guild, rule.channel);
          if (target && target.id !== message.channel.id) {
            await message.reply(
              `Bu mesaj <#${target.id}> kanalına daha uygun olabilir. Oraya tekrar yazar mısın?`,
            );
            return;
          }
        }
      }
    }
  } catch (err) {
    console.error("[MESAJ] hata:", err);
  }
});

// ---------------------------------------------------------------------------
// Olay: interactionCreate
// ---------------------------------------------------------------------------
client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  // Önce her zaman cevabı ertele — Discord'un 3 sn'lik penceresi içinde
  // yetişebilmek için. /ai ve /sc-istatistik gizli (ephemeral) olsun.
  const isEphemeral =
    interaction.commandName === "ai" ||
    interaction.commandName === "sc-istatistik";
  try {
    await interaction.deferReply(
      isEphemeral ? { flags: MessageFlags.Ephemeral } : {},
    );
  } catch (err) {
    console.error("[ETKİLEŞİM] deferReply başarısız:", err.message);
    return;
  }

  try {
    if (interaction.commandName === "sor") {
      const question = interaction.options.getString("soru", true);
      if (onCooldown(interaction.user.id)) {
        return interaction.editReply("⏳ Lütfen biraz bekle.");
      }
      const reply = await aiChat(
        interaction.user.id,
        interaction.member?.displayName || interaction.user.username,
        question,
      );
      await interaction.editReply(reply.slice(0, 1900));
      return;
    }

    if (interaction.commandName === "sc-istatistik") {
      if (faqStats.size === 0) {
        return interaction.editReply("Henüz hiçbir S-C sorusu cevaplanmadı.");
      }
      const lines = [...faqStats.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `• **${k}** — ${v}×`);
      return interaction.editReply(
        `**En çok cevaplanan başlıklar:**\n${lines.join("\n")}`,
      );
    }

    if (interaction.commandName === "ai") {
      if (!isAdmin(interaction.member)) {
        return interaction.editReply(
          "`/ai` komutunu yalnızca yöneticiler kullanabilir.",
        );
      }
      const command = interaction.options.getString("komut", true);
      let plan;
      try {
        plan = await aiInterpretCommand(command);
      } catch (err) {
        console.error("[YZ YORUM] hata:", err);
        return interaction.editReply("Üzgünüm, YZ bu komutu yorumlayamadı.");
      }

      if (!plan || plan.type === "unknown") {
        return interaction.editReply(
          `Bu komutu anlayamadım. ${plan?.explanation || ""}`.trim(),
        );
      }

      pendingActions.set(interaction.user.id, {
        plan,
        expiresAt: now() + 60_000,
      });

      const embed = new EmbedBuilder()
        .setTitle("Eylemi onayla")
        .setDescription(
          [
            describePlan(plan),
            "",
            "Onaylamak için **60 saniye** içinde bu kanala **EVET** yaz, iptal için **HAYIR** yaz.",
          ].join("\n"),
        )
        .setColor(0xfee75c);

      await interaction.editReply({ embeds: [embed] });

      await logAction(
        interaction.guild,
        "YZ moderasyonu istendi",
        `**Kim:** ${interaction.user.tag}\n**Komut:** \`${command}\`\n**Planlanan:** ${describePlan(plan)}`,
        0x5865f2,
      );
      return;
    }
  } catch (err) {
    console.error("[ETKİLEŞİM] hata:", err);
    await interaction
      .editReply("Bu komut işlenirken bir şeyler ters gitti.")
      .catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Süreç düzeyinde hata yakalayıcılar
// ---------------------------------------------------------------------------
process.on("unhandledRejection", (err) => {
  console.error("[unhandledRejection]", err);
});
process.on("uncaughtException", (err) => {
  console.error("[uncaughtException]", err);
});

// ---------------------------------------------------------------------------
// Giriş
// ---------------------------------------------------------------------------
client.login(DISCORD_TOKEN).catch((err) => {
  console.error("[GİRİŞ] Başarısız:", err);
  process.exit(1);
});
