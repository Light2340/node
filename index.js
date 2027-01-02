require('dotenv').config();
const fs = require('fs');
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  AttachmentBuilder
} = require('discord.js');
const sharp = require('sharp');
sharp.cache(false);
const resizedCardCache = new Map();
// Combines 3 card images side-by-side into one PNG buffer
async function createDropCollage(droppedCards) {
  const cardWidth = 806;
  const cardHeight = 1095;
  const gap = 20;
  const totalWidth = cardWidth * 3 + gap * 2;

  const cardBuffers = await Promise.all(
    droppedCards.map(async (card) => {
      if (resizedCardCache.has(card.id)) {
        return resizedCardCache.get(card.id);
      }
      try {
        const imgSource = await loadCardImageSource(card.image);
        const buf = await sharp(imgSource)
          .resize(cardWidth, cardHeight, { fit: 'fill' })
          .png()
          .toBuffer();
        resizedCardCache.set(card.id, buf);
        return buf;
      } catch (err) {
        console.error(`Drop image error for ${card.id}:`, err.message);
        const fallbackSvg = Buffer.from(`
          <svg width="${cardWidth}" height="${cardHeight}">
            <rect width="100%" height="100%" rx="20" fill="#2c3e50"/>
            <text x="50%" y="46%" font-family="sans-serif" font-size="36" font-weight="bold" fill="#ecf0f1" text-anchor="middle">${card.idol}</text>
            <text x="50%" y="54%" font-family="sans-serif" font-size="28" fill="#bdc3c7" text-anchor="middle">${card.id}</text>
          </svg>
        `);
        return sharp(fallbackSvg).png().toBuffer();
      }
    })
  );

  return await sharp({
    create: {
      width: totalWidth,
      height: cardHeight,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    }
  })
    .composite(
      cardBuffers.map((input, i) => ({
        input,
        left: i * (cardWidth + gap),
        top: 0
      }))
    )
    .webp({ quality: 90 })
    .toBuffer();
}
const staticCards = require('./cards.js');
let customCards = []; // Cards uploaded via /add-card (saved in MongoDB)
let cards = [...staticCards];

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const activeDrops = new Map();
const activeInventories = new Map(); // Stores open /inventory pages in memory
const invThumbCache = new Map(); // Caches small binder thumbnails in RAM for fast page flips 
const CARDS_PER_PAGE = 10;

// Builds the embed and Prev/Next buttons for a specific inventory page
async function getStackedThumbBuffer(card, count, thumbW, thumbH) {
  let baseBuf = invThumbCache.get(card.id);
  if (!baseBuf) {
    try {
      const imgSource = await loadCardImageSource(card.image);
      baseBuf = await sharp(imgSource)
        .resize(thumbW, thumbH, { fit: 'fill' })
        .webp({ quality: 75, effort: 1 })
        .toBuffer();
    } catch (err) {
      console.error(`Missing image for ${card.id} (${card.image}):`, err.message);
      // Clean dark placeholder card so the binder still renders without crashing
      const safeId = String(card.id || 'UNKNOWN').replace(/[<>&'"]/g, '');
      const safeIdol = String(card.idol || 'Legacy Card').replace(/[<>&'"]/g, '');
      const fallbackSvg = Buffer.from(`
        <svg width="${thumbW}" height="${thumbH}">
          <rect width="100%" height="100%" rx="12" fill="#2c3e50"/>
          <text x="50%" y="46%" font-family="sans-serif" font-size="16" font-weight="bold" fill="#ecf0f1" text-anchor="middle">${safeIdol}</text>
          <text x="50%" y="58%" font-family="sans-serif" font-size="13" fill="#bdc3c7" text-anchor="middle">${safeId}</text>
        </svg>
      `);
      baseBuf = await sharp(fallbackSvg).webp({ quality: 75 }).toBuffer();
    }
    invThumbCache.set(card.id, baseBuf);
  }

  if (count <= 1) return baseBuf;

  const badgeSvg = Buffer.from(`
    <svg width="${thumbW}" height="${thumbH}">
      <rect x="${thumbW - 62}" y="${thumbH - 36}" width="54" height="28" rx="8" fill="rgba(15, 15, 25, 0.88)" stroke="#ffffff" stroke-width="1.5"/>
      <text x="${thumbW - 35}" y="${thumbH - 16}" font-family="sans-serif" font-size="18" font-weight="bold" fill="#ffffff" text-anchor="middle">x${count}</text>
    </svg>
  `);

  return sharp(baseBuf)
    .composite([{ input: badgeSvg, top: 0, left: 0 }])
    .webp({ quality: 75, effort: 1 })
    .toBuffer();
}

// IMAGE ONLY AND 'PREV' AND 'NEXT' BUTTONS
async function loadCardImageSource(imagePathOrData) {
  if (typeof imagePathOrData === 'string') {
    if (imagePathOrData.startsWith('data:image/')) {
      const base64Part = imagePathOrData.split(',')[1];
      return Buffer.from(base64Part, 'base64');
    }
    if (imagePathOrData.startsWith('http')) {
      const res = await fetch(imagePathOrData);
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching image URL`);
      return Buffer.from(await res.arrayBuffer());
    }
  }
  return imagePathOrData;
}
async function buildInventoryPage(username, ownerId, stackedCards, totalOwnedCount, page) {
  const totalPages = Math.max(1, Math.ceil(stackedCards.length / CARDS_PER_PAGE));
  const parsedPage = Number.isFinite(Number(page)) ? Number(page) : 0;
  const safePage = Math.max(0, Math.min(parsedPage, totalPages - 1));
  const start = safePage * CARDS_PER_PAGE;
  const pageItems = stackedCards.slice(start, start + CARDS_PER_PAGE);

  const cols = 5;
  const rows = Math.ceil(pageItems.length / cols);
  const thumbW = 180;
  const thumbH = 245;
  const gap = 10;

  const gridWidth = cols * thumbW + (cols - 1) * gap;
  const gridHeight = rows * thumbH + (rows - 1) * gap;

  const thumbBuffers = await Promise.all(
    pageItems.map(({ card, count }) => getStackedThumbBuffer(card, count, thumbW, thumbH))
  );

  const gridBuffer = await sharp({
    create: {
      width: gridWidth,
      height: gridHeight,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    }
  })
    .composite(
      thumbBuffers.map((input, idx) => ({
        input,
        left: (idx % cols) * (thumbW + gap),
        top: Math.floor(idx / cols) * (thumbH + gap)
      }))
    )
    .webp({ quality: 75, effort: 1 })
    .toBuffer();

  const attachment = new AttachmentBuilder(gridBuffer, { name: 'binder.webp' });

  // Image-only embed (no text description!)
  const embed = new EmbedBuilder()
    .setTitle(`📒 ${username}'s Binder (${stackedCards.length} unique • ${totalOwnedCount} total)`)
    .setImage('attachment://binder.webp')
    .setColor(0xffffff)
    .setFooter({ text: `Page ${safePage + 1} of ${totalPages}` });

  const components = [];
  if (totalPages > 1) {
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`invpage_${ownerId}_${safePage - 1}`)
        .setLabel('◀️ Prev')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage === 0),
      new ButtonBuilder()
        .setCustomId(`invpage_${ownerId}_${safePage + 1}`)
        .setLabel('Next ▶️')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage >= totalPages - 1)
    );
    components.push(row);
  }

  return { embeds: [embed], files: [attachment], components };
}
const activeCollections = new Map(); // Stores open /collection pages in memory
const bwThumbCache = new Map();      // Caches black-and-white thumbnails for unowned cards

// Helper to get either a full-color thumbnail (owned) or black-and-white thumbnail (missing)
async function getCollectionThumbBuffer(card, isOwned, thumbW, thumbH) {
  let colorBuf = invThumbCache.get(card.id);
  if (!colorBuf) {
    try {
      const imgSource = await loadCardImageSource(card.image);
      colorBuf = await sharp(imgSource)
        .resize(thumbW, thumbH, { fit: 'fill' })
        .webp({ quality: 75, effort: 1 })
        .toBuffer();
    } catch (err) {
      console.error(`Collection image error for ${card.id}:`, err.message);
      const safeId = String(card.id || 'UNKNOWN').replace(/[<>&'"]/g, '');
      const safeIdol = String(card.idol || 'Card').replace(/[<>&'"]/g, '');
      const fallbackSvg = Buffer.from(`
        <svg width="${thumbW}" height="${thumbH}">
          <rect width="100%" height="100%" rx="12" fill="#2c3e50"/>
          <text x="50%" y="46%" font-family="sans-serif" font-size="16" font-weight="bold" fill="#ecf0f1" text-anchor="middle">${safeIdol}</text>
          <text x="50%" y="58%" font-family="sans-serif" font-size="13" fill="#bdc3c7" text-anchor="middle">${safeId}</text>
        </svg>
      `);
      colorBuf = await sharp(fallbackSvg).webp({ quality: 75 }).toBuffer();
    }
    invThumbCache.set(card.id, colorBuf);
  }

  // Return full-color image if owned
  if (isOwned) return colorBuf;

  // Return cached black-and-white image if unowned
  let bwBuf = bwThumbCache.get(card.id);
  if (!bwBuf) {
    bwBuf = await sharp(colorBuf)
      .grayscale()
      .modulate({ brightness: 0.85 }) // Slightly dimmed so unowned cards stand out clearly
      .webp({ quality: 75, effort: 1 })
      .toBuffer();
    bwThumbCache.set(card.id, bwBuf);
  }
  return bwBuf;
}

// Builds the visual color + B&W collection grid and Prev/Next buttons
async function buildCollectionPage(username, ownerId, collectionItems, ownedCount, page) {
  const totalPages = Math.ceil(collectionItems.length / CARDS_PER_PAGE); // 10 cards per page (5x2)
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * CARDS_PER_PAGE;
  const pageItems = collectionItems.slice(start, start + CARDS_PER_PAGE);

  const cols = 5;
  const rows = Math.ceil(pageItems.length / cols);
  const thumbW = 180;
  const thumbH = 245;
  const gap = 10;

  const gridWidth = cols * thumbW + (cols - 1) * gap;
  const gridHeight = rows * thumbH + (rows - 1) * gap;

  const thumbBuffers = await Promise.all(
    pageItems.map(({ card, isOwned }) => getCollectionThumbBuffer(card, isOwned, thumbW, thumbH))
  );

  const gridBuffer = await sharp({
    create: {
      width: gridWidth,
      height: gridHeight,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    }
  })
    .composite(
      thumbBuffers.map((input, idx) => ({
        input,
        left: (idx % cols) * (thumbW + gap),
        top: Math.floor(idx / cols) * (thumbH + gap)
      }))
    )
    .webp({ quality: 75, effort: 1 })
    .toBuffer();

  const attachment = new AttachmentBuilder(gridBuffer, { name: 'collection.webp' });
  const pct = Math.round((ownedCount / collectionItems.length) * 100);

  // Clean list below the grid showing ✅ (color) vs ⬛ (black & white) + Card IDs
  const list = pageItems
    .map(({ card, isOwned }) => {
      const statusIcon = isOwned ? '✅' : '⬛';
      const eventTag = card.event ? ` 🎉 *(${card.event})*` : '';
      return `${statusIcon} \`${card.id}\` — **${card.idol}** (${card.group}) • *${card.era}* **[${card.rarity}]**${eventTag}`;
    })
    .join('\n');

  const embed = new EmbedBuilder()
    .setTitle(`📚 ${username}'s Collection (${ownedCount} / ${collectionItems.length} • ${pct}%)`)
    .setDescription(list)
    .setImage('attachment://collection.webp')
    .setColor(0xffffff)
    .setFooter({ text: `Page ${safePage + 1} of ${totalPages} • Color = Owned | Black & White = Missing` });

  const components = [];
  if (totalPages > 1) {
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`colpage_${ownerId}_${safePage - 1}`)
        .setLabel('◀️ Prev')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage === 0),
      new ButtonBuilder()
        .setCustomId(`colpage_${ownerId}_${safePage + 1}`)
        .setLabel('Next ▶️')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage >= totalPages - 1)
    );
    components.push(row);
  }

  return { embeds: [embed], files: [attachment], components };
}
const activeMissingViews = new Map(); // Stores open /view missing sessions in memory

// Builds a single full-resolution missing card page with Prev/Next buttons
async function buildMissingViewPage(ownerId, missingCards, index) {
  const total = missingCards.length;
  const safeIndex = Math.max(0, Math.min(index, total - 1));
  const card = missingCards[safeIndex];

  const fullBuffer = await sharp(card.image)
    .resize(806, 1095, { fit: 'fill' })
    .webp({ quality: 90 })
    .toBuffer();

  const attachment = new AttachmentBuilder(fullBuffer, { name: 'missing-card.webp' });

  const eventLine = card.event ? `\n**Event:** 🎉 ${card.event}` : card.birthday ? `\n**Special:** 🎂 Birthday` : '';

  const embed = new EmbedBuilder()
    .setTitle(`${card.idol} — ${card.group}`)
    .setDescription(
      `**Era:** ${card.era}\n` +
      `**Rarity:** ${card.rarity}\n` +
      `**Card ID:** \`${card.id}\`${eventLine}`
    )
    .setImage('attachment://missing-card.webp')
    .setColor(0xffffff)
    .setFooter({ text: `Missing Card ${safeIndex + 1} of ${total}` });

  const components = [];
  if (total > 1) {
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`missview_${ownerId}_${safeIndex - 1}`)
        .setLabel('◀️ Prev')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safeIndex === 0),
      new ButtonBuilder()
        .setCustomId(`missview_${ownerId}_${safeIndex + 1}`)
        .setLabel('Next ▶️')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safeIndex >= total - 1)
    );
    components.push(row);
  }

  return { embeds: [embed], files: [attachment], components };
}
let activeEvent = {
  active: false,
  name: 'None'
};

// Shop Prices in Tracks (adjust numbers anytime!)
const SHOP_PRICES = {
  REC: 200,      // Random REC card
  DRAFT: 350,      // Random DRAFT card
  DEMO: 750,      // Random DEMO card
  PLATINUM: 1500,     // Random PLATINUM card
  bday_card: 5000,
  event_card: 7500,   // Random card from active event
  boost_group: 500,   // 3x drop rate for a chosen group (lasts 5 drops)
  boost_idol: 600,    // 4x drop rate for a chosen idol (lasts 5 drops)
  boost_event: 1000,  // 2x drop rate for an active event (lasts 5 drops)
  box_random5: 600,   // Box: 5 random cards
  box_group5: 900,    // Box: 5 cards from a chosen group
  box_idol5: 1100,    // Box: 5 cards of a chosen idol
  box_bday3: 1000,     // Box: 3 birthday cards
  box_event2: 1200    // Box: 2 active event cards
};
const BOX_NAMES = {
  box_random5: 'Pinapple Burgah', // 5 random cards
  box_group5: 'Big Hug', // 5 group cards
  box_idol5: "I'm Foive", // 5 idol cards
  box_bday3: 'Half of 52', // 3 birthday cards
  box_event2: 'SurprISE' // 2 active event cards
};
const BOOST_NAMES = {
  boost_group: '8 is FATE', // 3x drop rate for a chosen group (lasts 5 drops)
  boost_idol: "CB97's Choice", // 4x drop rate for a chosen idol (lasts 5 drops)
  boost_event: "WolfChan's Magic Touch" // 2x drop rate for an active event (lasts 5 drops)
};
const BOOST_DURATION = 5; // Number of drops a boost lasts
// Upgrade getUser to track active power-up boosts
function getUser(db, userId) {
  if (!db[userId] || Array.isArray(db[userId])) {
    db[userId] = { balance: 0, cards: [], bag: [], cooldowns: {}, boost: null };
  }
  if (!Array.isArray(db[userId].bag)) db[userId].bag = [];
  if (!db[userId].cooldowns) db[userId].cooldowns = {};
  if (typeof db[userId].balance !== 'number') db[userId].balance = 0;
  if (db[userId].boost === undefined) db[userId].boost = null;
  if (typeof db[userId].bio !== 'string') db[userId].bio = '';
  if (db[userId].favoriteCard === undefined) db[userId].favoriteCard = null;
  if (!db[userId].reminders) {
    db[userId].reminders = { enabled: {}, notified: {}, channelId: null };
  }
  if (!db[userId].reminders.enabled) db[userId].reminders.enabled = {};
  if (!db[userId].reminders.notified) db[userId].reminders.notified = {};
  const LEGACY_CARD_MAP = {
    'BC-TT-01': 'SKZBCRE.01',
    'BC-GT-02': 'SKZBCDR.01',
    'BC-HP-03': 'SKZBCDE.01',
    'BC-FO-04': 'SKZBCPL.01',
    'LK-FO-04': 'SKZLKPL.01',
    'CB-FO-04': 'SKZCBPL.01',
    'HJ-FO-04': 'SKZHJPL.01',
    'HN-FO-04': 'SKZHNPL.01',
    'FX-FO-04': 'SKZFXPL.01',
    'SM-FO-04': 'SKZSMPL.01',
    'IN-FO-04': 'SKZINPL.01',
    'HJ-GH-03': 'ATZHJDE.01',
    'SH-GH-03': 'ATZSHDE.01',
    'JH-GH-03': 'ATZJHDE.01',
    'SN-GH-03': 'ATZSNDE.01',
    'MG-GH-03': 'ATZMGDE.01',
    'WY-GH-03': 'ATZWYDE.01',
    'YS-GH-03': 'ATZYSDE.01',
    'YH-GH-03': 'ATZYHDE.01',
    'HS-RU-03': 'ENHSDE.01',
    'SH-RU-03': 'ENSHDE.01',
    'SO-RU-03': 'ENSODE.01',
    'NK-RU-03': 'ENNKDE.01',
    'JW-RU-03': 'ENJWDE.01',
    'JA-RU-03': 'ENJADE.01',
    'JK-RU-03': 'ENJKDE.01',
    'EK-FD-01': 'DDEKRE.01',
    'EV-FD-01': 'DDEVRE.01',
    'JH-FD-01': 'DDJHRE.01',
    'JW-FD-01': 'DDJWRE.01',
    'YS-FD-01': 'DDYSRE.01',
    'BI-CO-02': 'SOBIDR.01',
  };

  if (db[userId].favoriteCard && LEGACY_CARD_MAP[db[userId].favoriteCard]) {
    db[userId].favoriteCard = LEGACY_CARD_MAP[db[userId].favoriteCard];
  }

  db[userId].cards = db[userId].cards.map(savedCard => {
    if (!savedCard) return savedCard;

    const mappedId = LEGACY_CARD_MAP[savedCard.id] || savedCard.id;
    const latestById = cards.find(c => c.id === mappedId);
    if (latestById) return { ...latestById };

    if (savedCard.image) {
      const latestByImage = cards.find(c => c.image === savedCard.image);
      if (latestByImage) return { ...latestByImage };
    }

    return savedCard;
  });

  return db[userId];
}
//loads and saves user inventories
const mongoose = require('mongoose');

// MongoDB Schema to store all player profiles
const botDataSchema = new mongoose.Schema({
  key: { type: String, unique: true },
  data: { type: mongoose.Schema.Types.Mixed, default: {} }
});
const BotData = mongoose.model('BotData', botDataSchema);

let dbCache = {}; // Fast in-memory copy synced to MongoDB
let dbLoaded = false;
let earlySupporterOpen = true;

function loadDB() {
  return dbCache;
}

function saveDB(data) {
  dbCache = data;
   if (!dbLoaded) {
    console.warn('⚠️ Skipped saveDB() because MongoDB has not finished loading yet.');
    return;
  }
  // Strip heavy base64 image strings from player inventories
  for (const uId of Object.keys(dbCache || {})) {
    const p = dbCache[uId];
    if (p && Array.isArray(p.cards)) {
      p.cards = p.cards.map(c => {
        if (c && typeof c.image === 'string' && c.image.startsWith('data:image/')) {
          const { image, ...cardWithoutBase64 } = c;
          return cardWithoutBase64;
        }
        return c;
      });
    }
  }
  BotData.findOneAndUpdate(
    { key: 'main_db' },
    { data: dbCache },
    { upsert: true }
  ).catch(err => console.error('MongoDB save error:', err));
}
const CURRENCY_NAME = 'Tracks';

const COOLDOWNS = {
  drop: 10 * 60 * 1000,  // 10 Minutes
  claim: 1 * 60 * 1000,  // 1 Minute
  minigame: 15 * 60 * 1000, // 15 Minutes
  produce: 30 * 60 * 1000,  // 30 Minutes
  daily: 24 * 60 * 60 * 1000,  // 24 hours
  weekly: 7 * 24 * 60 * 60 * 1000,  // 7 days
  monthly: 30 * 24 * 60 * 60 * 1000 // 30 days
};

const REWARDS = {
  daily: 1000,
  weekly: 5000,
  monthly: 15000
};

// Automatically upgrades old user entries so existing cards stay safe
function formatTime(ms) {
  const seconds = Math.floor((ms / 1000) % 60);
  const minutes = Math.floor((ms / (1000 * 60)) % 60);
  const hours = Math.floor((ms / (1000 * 60 * 60)) % 24);
  const days = Math.floor(ms / (1000 * 60 * 60 * 24));

  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 && days === 0) parts.push(`${seconds}s`);
  return parts.join(' ') || '0s';
}
function formatDiscordCountdown(ms) {
  const readyAtSeconds = Math.floor((Date.now() + ms) / 1000);
  return `<t:${readyAtSeconds}:R>`;
}
// Pick a random card using rarity weights
function getRandomCard(user = null, pool = cards) {
  if (!pool || pool.length === 0) return null;

  const db = loadDB();
  const activeEvent = db.activeEvent || { active: false, name: 'None' };
  const activeBirthday = db.activeBirthday || {active: false, month: 'None'};

  // Filter out event cards unless that event is active
  const eligibleCards = pool.filter(card => {
    if (card.droppable === false) return false;
    const rarityUpper = (card.rarity || '').toUpperCase();

    const isEventCard = rarityUpper === 'BONUS_TRACK' || Boolean(card.event);
    if (isEventCard) {
      if (!activeEvent.active) return false;
      const cardEventName = (card.Event || card.era || '').trim().toLowerCase();
      return cardEventName === activeEvent.name.trim().toLowerCase();
    }

    const isBirthdayCard =
    rarityUpper === 'BIRTHDAY_LIVESTREAM' ||
    rarityUpper === 'EXECTUTIVE_SPECIAL' ||
    Boolean(card.birthday);
  if (isBirthdayCard) {
    if (!activeBirthday.active) return false;
    const targetMonth = (activeBirthday.month || '').trim().toLowerCase();
    if (!targetMonth || targetMonth === 'all' || targetMonth === 'any') return true;
    const cardTag = `${card.event || ''} ${card.era || ''}`.trim().toLowerCase();
    return cardTag.includes(targetMonth);
  }

  return true;
});
    

  const poolToUse = eligibleCards.length > 0 ? eligibleCards : pool;

  const weightedPool = poolToUse.map(card => {
    let w = card.weight || 10;
    if (user && user.boost && user.boost.remaining > 0) {
      if (user.boost.type === 'group' && card.group.toLowerCase() === String(user.boost.target || '').toLowerCase()) {
        w *= 3; // 3x weight boost for chosen group
      }
      if (user.boost.type === 'idol' && card.idol.toLowerCase() === String(user.boost.target || '').toLowerCase()) {
        w *= 4; // 4x weight boost for chosen idol
      }
      if (
        user.boost.type === 'event' &&
        ((card.rarity || '').toUpperCase() === 'BONUS_TRACK' ||
          (card.event && card.event.toLowerCase() === String(user.boost.target || '').toLowerCase()))
      ) {
        w *= 2; // 2x weight boost for event cards
      }
    }
    return { card, weight: w };
  });

  const totalWeight = weightedPool.reduce((sum, item) => sum + item.weight, 0);
  let random = Math.random() * totalWeight;
  for (const item of weightedPool) {
    if (random < item.weight) return item.card;
    random -= item.weight;
  }
  return weightedPool[0].card;
}
// EVERYONE COMMANDS
const commands = [
  new SlashCommandBuilder()
    .setName('drop')
    .setDescription('Drop 3 random K-pop photocards claim 1 and other players can claim the others!'),
    new SlashCommandBuilder()
    .setName('inventory')
    .setDescription('View all the photocards in your collection.')
    .addStringOption(opt => opt.setName('group').setDescription('Filter by group name'))
    .addStringOption(opt => opt.setName('idol').setDescription('Filter by idol name'))
    .addStringOption(opt => opt.setName('rarity').setDescription('Filter by rarity').addChoices(
        { name: 'REC', value: 'REC' },
        { name: 'DRAFT', value: 'DRAFT' },
        { name: 'DEMO', value: 'DEMO' },
        { name: 'PLATINUM', value: 'PLATINUM' },
        { name: 'Birthday Livestream', value: 'BIRTHDAY_LIVESTREAM'},
        { name: 'Bonus Track', value: 'BONUS_TRACK'}
      )
    )
    .addStringOption(opt => opt.setName('event').setDescription('Filter by event name (or type "any")')),
    // /shop
  new SlashCommandBuilder()
    .setName('music-shop')
    .setDescription('View all cards, power-ups, and boxes available for Tracks.'),

  // /buy
  new SlashCommandBuilder()
    .setName('buy')
    .setDescription('Spend your Tracks on cards, power-ups, or boxes!')
    .addStringOption(opt =>
      opt
        .setName('item')
        .setDescription('What do you want to buy?')
        .setRequired(true)
        .addChoices(
          { name: 'Specific Card (REC-PLATINUM Enter Card code in traget)', value: 'specific_card' },
          { name: `Random Birthday Livestream Card (${SHOP_PRICES.bday_card} Tracks)`, value: 'bday_card'},
          { name: `Random Active Event Card (${SHOP_PRICES.event_card} Tracks)`, value: 'event_card' },
          { name: `8 is Fate (${SHOP_PRICES.boost_group} Tracks)`, value: 'boost_group' },
          { name: `CB97's Choice (${SHOP_PRICES.boost_idol} Tracks)`, value: 'boost_idol' },
          { name: `Wolf-Chan's Magic Touch (${SHOP_PRICES.boost_event} Tracks)`, value: 'boost_event'},
          { name: `Pinneapple Burgah (${SHOP_PRICES.box_random5} Tracks)`, value: 'box_random5' },
          { name: `Big Hug (${SHOP_PRICES.box_group5} Tracks)`, value: 'box_group5' },
          { name: `I'm Foive (${SHOP_PRICES.box_idol5} Tracks)`, value: 'box_idol5' },
          { name: `Half of 52 (${SHOP_PRICES.box_bday3} Tracks)`, value: 'box_bday3' },
          { name: `SurprISE (${SHOP_PRICES.box_event2} Tracks)`, value: 'box_event2' }
        )
    )
    .addStringOption(opt =>
      opt
        .setName('target')
        .setDescription('Specific Card Code/Group or Idol name (required for Group/Idol boosts and Group/Idol boxes)')
        .setRequired(false)
    ),


  new SlashCommandBuilder()
    .setName('view')
    .setDescription('Inspect any card in full 806x1095 size!')
    .addSubcommand(sub =>
      sub
        .setName('owned')
        .setDescription('View a card from your own /inventory')
        .addStringOption(opt => 
          opt
          .setName('code')
          .setDescription('Card ID you own and want to view')
          .setRequired(true))
    )
     .addSubcommand(sub =>
      sub
        .setName('missing')
        .setDescription('Browse all cards you are missing with Prev/Next buttons')
        .addStringOption(opt => opt.setName('group').setDescription('Filter missing cards by group'))
        .addStringOption(opt => opt.setName('idol').setDescription('Filter missing cards by idol'))
        .addStringOption(opt =>
          opt.setName('rarity').setDescription('Filter missing cards by rarity').addChoices(
            { name: 'DRAFT', value: 'DRAFT' },
            { name: 'DEMO', value: 'DEMO' },
            { name: 'REC', value: 'REC' },
            { name: 'PLATINUM', value: 'PLATINUM' },
            { name: 'Birthday Livestream', value: 'BIRTHDAY_LIVESTREAM'},
            { name: 'Executive Special', value: 'EXECUTIVE_SPECIAL'},
            { name: 'Executive Special', value: 'EXECUTIVE_SPECIAL'},
            { name: 'Bonus Track', value: 'BONUS_TRACK'}
          )
        )
        .addStringOption(opt => opt.setName('card_id').setDescription('Jump directly to a specific missing Card ID'))
    ),
  
  new SlashCommandBuilder()
    .setName('bank')
    .setDescription(`Check how many ${CURRENCY_NAME} you have.`),
  new SlashCommandBuilder()
    .setName('daily')
    .setDescription(`Claim your daily ${CURRENCY_NAME} and 1 Random Card reward!`),
  new SlashCommandBuilder()
    .setName('weekly')
    .setDescription(`Claim your weekly ${CURRENCY_NAME} and 3 Random Cards reward!`),
  new SlashCommandBuilder()
    .setName('monthly')
    .setDescription(`Claim your monthly ${CURRENCY_NAME} and 5 Random Cards reward!`),
  new SlashCommandBuilder()
    .setName('cooldowns')
    .setDescription('Check your cooldown timers.'),
  new SlashCommandBuilder()
    .setName('trade')
    .setDescription('Trade one of your photocards with another player.')
    .addUserOption(opt =>
      opt.setName('user').setDescription('Who do you want to trade with?').setRequired(true)
    )
    .addStringOption(opt =>
      opt.setName('your_card').setDescription('Card code/Card you are offering').setRequired(true)
    )
    .addStringOption(opt =>
      opt.setName('their_card').setDescription('Card code/Card you want in return').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('gift')
    .setDescription('Gift a card from your inventory to another player')
    .addUserOption(opt => 
      opt.setName('user')
      .setDescription('Player you wish to gift')
      .setRequired(true))
    .addStringOption(opt =>
      opt.setName('code')
      .setDescription('Card Codes separated by a comma (eg. SKZBCPL.01, SKZHJPL.01')
      .setRequired(true)),
  new SlashCommandBuilder()
    .setName('profile')
    .setDescription('View your profile.')
    .addSubcommand(sub =>
      sub
       .setName('view')
       .setDescription('View your your profile or a friends profile.')
       .addUserOption(opt => opt.setName('user').setDescription('User whose profile to view. (leave blank to view your own)').setRequired(false))
    )
    .addSubcommand(sub =>
      sub
        .setName('bio')
        .setDescription('Set a bio for your profile.')
        .addStringOption(opt => 
          opt
          .setName('text')
          .setDescription('Your new bio text (max 200 characters)')
          .setMaxLength(200)
          .setRequired(true)
        )
      )
      .addSubcommand(sub =>
      sub
        .setName('favorite')
        .setDescription('Set your favorite owned card to display on your profile')
        .addStringOption(opt =>
          opt
            .setName('card_id')
            .setDescription('Card ID of a card you own (e.g., BC-TT-01)')
            .setRequired(true)
        )
   ),


  new SlashCommandBuilder()
    .setName('collection')
    .setDescription('View your collection of cards. Filter them by group, idol, rarity, or event.')
    .addStringOption(opt => opt.setName('group').setDescription('Filter by group name'))
    .addStringOption(opt => opt.setName('idol').setDescription('Filter by idol name'))
    .addStringOption(opt =>
      opt.setName('rarity').setDescription('Filter by rarity').addChoices(
        { name: 'REC', value: 'REC' },
        { name: 'DRAFT', value: 'DRAFT' },
        { name: 'DEMO', value: 'DEMO' },
        { name: 'PLATINUM', value: 'PLATINUM' },
        { name: 'Birthday Livestream', value: 'BIRTHDAY_LIVESTREAM'},
        { name: 'Executive Special', value: 'EXECUTIVE_SPECIAL'},
        { name: 'Bonus Track', value: 'BONUS_TRACK'}
      )
    )
    .addStringOption(opt => opt.setName('event').setDescription('Filter by event name (or type "any")')),
  new SlashCommandBuilder()
    .setName('produce')
    .setDescription(`Produce a song in the studio and earn ${CURRENCY_NAME} every 30 minutes!`),
  new SlashCommandBuilder()
    .setName('use-boost')
    .setDescription(`Use a boost to increase your chances of getting rare cards.`)
     .addStringOption(opt =>
      opt
        .setName('boost')
        .setDescription('Which boost from your bag do you want to activate?')
        .setRequired(true)
        .addChoices(
          { name: `${BOOST_NAMES.boost_group} (3x Group Rate)`, value: 'boost_group' },
          { name: `${BOOST_NAMES.boost_idol} (4x Idol Rate)`, value: 'boost_idol' },
          { name: `${BOOST_NAMES.boost_event} (2x Event Rate)`, value: 'boost_event' }
        )
    )
    .addStringOption(opt =>
      opt
        .setName('target')
        .setDescription('Group or Idol name (if you did not pick one when buying)')
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName('open-box')
    .setDescription(`Open a box you purchased from the /music-shop.`)
    .addStringOption(opt =>
      opt
        .setName('box')
        .setDescription('Which box from your bag do you want to open?')
        .setRequired(true)
        .addChoices(
          { name: `${BOX_NAMES.box_random5} (5 Random Cards)`, value: 'box_random5' },
          { name: `${BOX_NAMES.box_group5} (5 Group Cards)`, value: 'box_group5' },
          { name: `${BOX_NAMES.box_idol5} (5 Idol Cards)`, value: 'box_idol5' },
          { name: `${BOX_NAMES.box_bday3} (3 Birthday Cards)`, value: 'box_bday3' },
          { name: `${BOX_NAMES.box_event2} (2 Event Cards)`, value: 'box_event2' }
        )
    )
    .addStringOption(opt =>
      opt
        .setName('target')
        .setDescription('Group or Idol name (if you did not pick one when buying)')
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName('reminders')
    .setDescription('Toggle DM reminders for /drop, /daily, /weekly, /monthly, /claim, and /produce are ready.')
    .addStringOption(opt =>
      opt
        .setName('command')
        .setDescription('Choose which reminder to toggle (or "all" / "status")')
        .setRequired(true)
        .addChoices(
          { name: 'All Cooldowns (Toggle All On/Off)', value: 'all' },
          { name: '/drop', value: 'drop' },
          { name: '/claim', value: 'claim' },
          { name: '/produce', value: 'produce' },
          { name: '/daily', value: 'daily' },
          { name: '/weekly', value: 'weekly' },
          { name: '/monthly', value: 'monthly' },
          { name: 'View Reminder Status', value: 'status' }
        )
    ),
  new SlashCommandBuilder()
    .setName('minigame')
    .setDescription('Play a game to earn Tracks!'),
      // STAFF Commands
  new SlashCommandBuilder()
    .setName('set-event')
    .setDescription('[Staff] Turn a shop/drop event on or off.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addBooleanOption(opt => opt.setName('active').setDescription('True to turn event ON, False to turn OFF').setRequired(true))
    .addStringOption(opt => opt.setName('name').setDescription('Event name matching cards.js (e.g., Halloween 2026)')),
  new SlashCommandBuilder()
    .setName('set-birthday')
    .setDescription('Turn on/off Birthday Livestream and Executive Special drops for the month')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addBooleanOption(opt =>
      opt
      .setName('active')
      .setDescription('True to turn on Birthday Drops, Flas to turn Off')
      .setRequired(true)
    )  
    .addStringOption(opt =>
      opt
      .setName('month')
      .setDescription('Month/Era filter matching cards (e.g., January 2027 or "all" for all BD cards')
      .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName('give-tracks')
    .setDescription(`[Staff] Give ${CURRENCY_NAME} to a player.`)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator) // Hides from normal members
    .addUserOption(opt =>
      opt.setName('user').setDescription('Player to reward').setRequired(true)
    )
    .addIntegerOption(opt =>
      opt.setName('amount').setDescription('Amount of Tracks to give').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('spawn-card')
    .setDescription('Drop 5 claimable cards into the channel (Staff only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(opt =>
      opt.setName('ids').setDescription('Optional: 1 Card ID (spawns 5x) or up to 5 comma-separated Card IDs').setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName('showcase')
    .setDescription('Start a flash giveaway for a card where players click to join (Staff only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(opt =>
      opt.setName('id').setDescription('Exact Card ID to offer (leave blank for a random card)').setRequired(false)
    )
    .addIntegerOption(opt =>
      opt.setName('seconds').setDescription('How many seconds the giveaway stays open (15–300, default 60)').setMinValue(15).setMaxValue(300).setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName('reset-cooldowns')
    .setDescription('[Staff] Reset cooldown timers for a player.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addUserOption(opt =>
      opt.setName('user').setDescription('Player whose cooldowns to reset').setRequired(true)
    )
    .addStringOption(opt =>
      opt
        .setName('command')
        .setDescription('Which cooldown to reset (leave blank for ALL)')
        .setRequired(false)
        .addChoices(
          { name: 'All Cooldowns', value: 'all' },
          { name: '/drop', value: 'drop' },
          { name: '/daily', value: 'daily' },
          { name: '/weekly', value: 'weekly' },
          { name: '/monthly', value: 'monthly' }
        )
    ),
  new SlashCommandBuilder()
    .setName('add-card')
    .setDescription("[Staff] Add one or more specific cards directly to a player's inventory.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addUserOption(opt =>
      opt.setName('user').setDescription('Player receiving the cards').setRequired(true)
    )
    .addStringOption(opt =>
      opt.setName('card_id').setDescription('Card IDs separated by commas or spaces(e.g., SKZBCRE.01, SKZHJPL.01)')
      .setRequired(true)
    )
    .addIntegerOption(opt =>
      opt
        .setName('amount')
        .setDescription('Number of copies to add per card code (default: 1)')
        .setMinValue(1)
        .setMaxValue(25)
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName('remove-card')
    .setDescription("[Staff] Remove a card from a player's inventory by code.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addUserOption(opt =>
      opt.setName('user')
      .setDescription('Player whose card you want to remove')
      .setRequired(true)
    )
    .addStringOption(opt =>
      opt.setName('code')
      .setDescription('Card code you wish to remove (e.g., SKZBCRE.01)')
      .setRequired(true)
    )
    .addIntegerOption(opt =>
      opt
        .setName('amount')
        .setDescription('Number of copies to remove per card code (Default: 1)')
        .setMinValue(1)
        .setMaxValue(25)
        .setRequired(false)
    ),
     new SlashCommandBuilder()
    .setName('upload-card')
    .setDescription('Upload a new card directly to the bot (Admin only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addAttachmentOption(opt =>
      opt.setName('image').setDescription('Upload the card PNG/WebP image').setRequired(true)
    )
    .addStringOption(opt =>
      opt.setName('id').setDescription('Unique Card ID (e.g., SKZBCDE.02)').setRequired(true)
    )
    .addStringOption(opt =>
      opt.setName('idol').setDescription('Idol name (e.g., Bang Chan)').setRequired(true)
    )
    .addStringOption(opt =>
      opt.setName('group').setDescription('Group name (e.g., Stray Kids)').setRequired(true)
    )
    .addStringOption(opt =>
      opt.setName('era').setDescription('Era / Album name').setRequired(true)
    )
    .addStringOption(opt =>
      opt
        .setName('rarity')
        .setDescription('Card rarity')
        .setRequired(true)
        .addChoices(
          { name: 'REC (Common)', value: 'REC' },
          { name: 'DRAFT (Uncommon)', value: 'DRAFT' },
          { name: 'DEMO (Rare)', value: 'DEMO' },
          { name: 'PLATINUM (Ultra Rare)', value: 'PLATINUM' },
          { name: 'Birthday Livestream', value: 'BIRTHDAY_LIVESTREAM'},
          { name: 'Executive Special', value: 'EXECUTIVE_SPECIAL'},
          { name: 'Bonus Track', value: 'BONUS_TRACK'},
          { name: 'VIP Press', value: 'VIP_PRESS'}
        )
    )
    .addStringOption(opt =>
      opt.setName('event').setDescription('Optional Event Name (leave blank for regular card)').setRequired(false)
    )
    .addBooleanOption(opt =>
      opt.setName('birthday').setDescription('Is this a Birthday Box card?').setRequired(false)
    )
    .addBooleanOption(opt =>
      opt.setName('droppable')
        .setDescription('Can player pull this card? (Default: true)')
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('delete-card')
    .setDescription('Remove an uploaded card by Card ID (Admin only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption(opt =>
      opt.setName('id').setDescription('Exact Card ID to remove').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('fix-card')
    .setDescription('Fix the Image, Idol Name, Group Name')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addStringOption(opt =>
      opt.setName('id').setDescription('Exact Card ID to fix (e.g., XLHUDR.01)').setRequired(true)
    )
    .addStringOption(opt =>
      opt.setName('new_id').setDescription('Optional: Corrected Card ID').setRequired(false)
    )
    .addAttachmentOption(opt =>
      opt.setName('image').setDescription('Optional: New PNG/WebP image for this card').setRequired(false)
    )
     .addStringOption(opt =>
      opt.setName('idol').setDescription('Optional: Corrected Idol name').setRequired(false)
    )
    .addStringOption(opt =>
      opt.setName('group').setDescription('Optional: Corrected Group name').setRequired(false)
    )
    .addStringOption(opt =>
      opt.setName('era').setDescription('Optional: Corrected Era name').setRequired(false)
    )
    .addStringOption(opt =>
      opt.setName('rarity')
      .setDescription('Optional: Corrected Rarity')
      .setRequired(false)
      .addChoices(
        {name: 'REC', value: 'REC'},
        {name: 'DRAFT', value: 'DRAFT'},
        {name: 'DEMO', value: 'DEMO'},
        {name: 'PLATINUM', value: 'PLATINUM'},
        {name: 'Birthday Livestream', value: 'BIRTHDAY_LIVESTREAM'},
        { name: 'Executive Special', value: 'EXECUTIVE_SPECIAL'},
        {name: 'Bonus Track', value: 'BONUS_TRACK'},
        {name: 'VIP Press', value: 'VIP_PRESS'}
      )
    ),
    new SlashCommandBuilder()
      .setName('studio-delivery')
      .setDescription('Deliver a custom to an Early Supporter, Booster, or Staff')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
      .addUserOption(opt =>
        opt.setName('user')
          .setDescription('Player receiving the Custom Card.')
          .setRequired(true)
      )
      .addStringOption(opt =>
        opt.setName('code')
          .setDescription('Card ID to deliver')
          .setRequired(true)
      )
      .addStringOption(opt =>
        opt.setName('tier')
          .setDescription('Which Recipient tier embed to send')
          .setRequired(true)
          .addChoices(
            { name: 'Early Stay', value: 'early_supporter' },
            { name: 'Staff', value: 'staff' },
            { name: 'Booster', value: 'booster' }
          )
      )
      .addStringOption(opt =>
        opt.setName('note')
          .setDescription("Optional Custom Message from Chris' Studio")
          .setRequired(false)
      ),

  // Admin Commands
    new SlashCommandBuilder()
      .setName('role-panel')
      .setDescription('Post all 6 permanent self-assignable role embeds in this channel (Admin only)')
      .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('toggle-early')
    .setDescription('Open or close the limited-time Early Supporter role button (Admin only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
].map(cmd => cmd.toJSON());

client.once('clientReady', async () => {
  console.log(`Logged in as ${client.user.tag}!`);
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
  console.log('Commands (/drop, /inventory) registered!');
   setInterval(async () => {
    const db = loadDB();
    const now = Date.now();
    const reminderLabels = {
      drop: '🎴 Your **`/drop`** is ready!',
      claim: '✨ Your card **`/claim`** cooldown is over!',
      produce: '🎛️ Your **`/produce`** studio session is ready!',
      daily: '🎁 Your **`/daily`** reward is ready to claim!',
      weekly: '📦 Your **`/weekly`** reward is ready to claim!',
      monthly: '🏆 Your **`/monthly`** reward is ready to claim!'
    };

    let changed = false;

    for (const [userId, userData] of Object.entries(db)) {
      if (!userData || !userData.reminders || !userData.reminders.enabled) continue;
      if (!userData.cooldowns) continue;

      const readyMessages = [];

      for (const [cmd, duration] of Object.entries(COOLDOWNS)) {
        if (!userData.reminders.enabled[cmd]) continue;
        if (userData.reminders.notified?.[cmd]) continue;

        const lastUsed = userData.cooldowns[cmd] || 0;
        if (lastUsed > 0 && now - lastUsed >= duration) {
          readyMessages.push(reminderLabels[cmd] || `✅ **/${cmd}** is ready!`);
          if (!userData.reminders.notified) userData.reminders.notified = {};
          userData.reminders.notified[cmd] = true;
          changed = true;
        }
      }

      if (readyMessages.length > 0) {
        const alertText = `🔔 **Chris Bot Reminder:**\n${readyMessages.join('\n')}`;
        try {
          const discordUser = await client.users.fetch(userId);
          await discordUser.send(alertText);
        } catch {
          // Fallback to pinging in their last-used channel if their DMs are closed
          if (userData.reminders.channelId) {
            const channel = await client.channels.fetch(userData.reminders.channelId).catch(() => null);
            if (channel && channel.isTextBased()) {
              await channel.send(`<@${userId}> ${readyMessages.join(' • ')}`).catch(() => {});
            }
          }
        }
      }
    }

    if (changed) saveDB(db);
  }, 30 * 1000);
});

// 2. Handle slash commands and button clicks
client.on('interactionCreate', async interaction => {
  console.log('📩 Received interaction:', interaction.type, interaction.commandName || interaction.customId);
   try {
  if (interaction.isChatInputCommand()) {
    // PLAYER COMMANDS
          if (interaction.commandName === 'drop') {
      const db = loadDB();
      const user = getUser(db, interaction.user.id);
      const now = Date.now();
      const timeLeft = COOLDOWNS.drop - (now - (user.cooldowns.drop || 0));

      if (timeLeft > 0) {
        return interaction.reply({
          content: `⏳ You can drop again ${formatDiscordCountdown(timeLeft)}!`,
          ephemeral: true
        });
      }

      // Defer reply immediately so Discord waits while the 3 images stitch together
      await interaction.deferReply();

      try {
        let droppedCards = [getRandomCard(), getRandomCard(), getRandomCard()];
        let collageBuffer;

        console.time('Sharp Processing');
        try {
          collageBuffer = await createDropCollage(droppedCards);
        } catch (imgErr) {
          console.warn('⚠️ Drop collage failed on first try, retrying with fresh cards:', imgErr.message);
          droppedCards = [getRandomCard(), getRandomCard(), getRandomCard()];
          collageBuffer = await createDropCollage(droppedCards);
        }
        console.timeEnd('Sharp Processing');

        const ownedCounts = droppedCards.map(card =>
          user.cards.filter(c => c && c.id === card.id).length
        );
        const dropId = `${interaction.id}`;
        const attachment = new AttachmentBuilder(collageBuffer, { name: 'drop.webp' });

        const activeBoost =
          user.boost && (user.boost.remaining ?? user.boost.dropsLeft ?? 0) > 0
            ? user.boost
            : null;
        const boostLine = activeBoost
          ? `⚡ **Boost Active:** ${activeBoost.name}${activeBoost.target ? ` (**${activeBoost.target}**)` : ''} • **${Math.max(0, (activeBoost.remaining ?? activeBoost.dropsLeft ?? 1) - 1)}** boosted drop${Math.max(0, (activeBoost.remaining ?? activeBoost.dropsLeft ?? 1) - 1) === 1 ? '' : 's'} left after this\n\n`
          : '';
        // List all 3 cards inside a single embed
        const description = 
          boostLine +
          droppedCards
          .map((card, i) => {
            const count = ownedCounts[i];
            const statusTag = count > 0 ? `✅ Owned (x${count})` : '🆕 **NEW!**';
            return `**${i + 1}.** ${card.idol} (${card.group}) — *${card.era}* **[${card.rarity}]** • ${statusTag}`;
          })
          .join('\n');

        const singleEmbed = new EmbedBuilder()
          .setTitle(`✨ ${(interaction.member?.displayName || interaction.user.displayName)}'s Song Drop`)
          .setDescription(description)
          .setImage('attachment://drop.webp')
          .setColor(0xffffff)
          .setFooter({ text: 'Dropper gets first 5s • Expires in 2 minutes' });

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`dropclaim_${dropId}_0`).setLabel('1').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId(`dropclaim_${dropId}_1`).setLabel('2').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId(`dropclaim_${dropId}_2`).setLabel('3').setStyle(ButtonStyle.Primary)
        );

        activeDrops.set(dropId, {
          dropperId: interaction.user.id,
          createdAt: now,
          cards: droppedCards,
          claimedBy: [null, null, null]
        });

        console.time('Discord Upload');
        const replyMessage = await interaction.editReply({
          embeds: [singleEmbed],
          files: [attachment],
          components: [row]
        });
        console.timeEnd('Discord Upload');

        // ONLY charge the cooldown & update reminders AFTER the drop image sends successfully!
        const freshDb = loadDB();
        const freshUser = getUser(freshDb, interaction.user.id);
        freshUser.cooldowns.drop = Date.now();

        if (freshUser.boost && (freshUser.boost.remaining ?? freshUser.boost.dropsLeft ?? 0) > 0) {
          const currentLeft = freshUser.boost.remaining ?? freshUser.boost.dropsLeft ?? 1;
          const nextLeft = Math.max(0, currentLeft - 1);
          if (nextLeft === 0) {
            freshUser.boost = null;
          } else {
            freshUser.boost.remaining = nextLeft;
            freshUser.boost.dropsLeft = nextLeft;
          }
        }
        if (!freshUser.reminders) freshUser.reminders = { enabled: {}, notified: {}, channelId: null };
        if (!freshUser.reminders.notified) freshUser.reminders.notified = {};
        freshUser.reminders.notified.drop = false;
        freshUser.reminders.channelId = interaction.channelId;
        saveDB(freshDb);

        // Automatically expire unclaimed buttons after 2 minutes
        setTimeout(async () => {
          const dropData = activeDrops.get(dropId);
          if (!dropData) return; // Already finished & summarized if all 3 cards were claimed early
          activeDrops.delete(dropId);

          const expiredRow = new ActionRowBuilder().addComponents(
            dropData.cards.map((_, i) =>
              new ButtonBuilder()
                .setCustomId(`expired_${dropId}_${i}`)
                .setLabel(dropData.claimedBy[i] ? `${i + 1} (Claimed)` : `${i + 1} (Expired)`)
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(true)
            )
          );

          await replyMessage.edit({
            content: '⌛ This drop has expired!',
            components: [expiredRow]
          }).catch(() => {});

          const claimedLines = dropData.cards
            .map((card, i) => {
              if (!dropData.claimedBy[i]) return null;
              return `**Card #${i + 1}: ${card.idol}** (<@${dropData.claimedBy[i]}>)\n**Era:** ${card.era}\n'${card.rarity}'`;
            })
            .filter(Boolean);

          const summaryEmbed = new EmbedBuilder()
            .setTitle('⌛ Drop Expired — Claim Summary')
            .setDescription(
              claimedLines.length > 0
                ? claimedLines.join('\n\n')
                : '*No cards were claimed from this drop.*'
            )
            .setColor(0xffffff);

          await interaction.channel.send({ embeds: [summaryEmbed] }).catch(() => {});
        }, 2 * 60 * 1000);

      } catch (err) {
        console.error('❌ /drop failed:', err);
        activeDrops.delete(`${interaction.id}`);
        await interaction.editReply(
          '⚠️ Something went wrong generating your drop—**your cooldown was NOT used**, so you can run `/drop` again right away!'
        ).catch(() => {});
      }

      return;
    }
    if (interaction.commandName === 'minigame') {
      const db = loadDB();
      const user = getUser(db, interaction.user.id);
      const now = Date.now();
      const timeLeft = COOLDOWNS.minigame - (now - (user.cooldowns.minigame || 0));
      if (timeLeft >0) {
        return interaction.reply({
          content: `⏳ Take a breather! You can play again ${formatDiscordCountdown(timeLeft)}.`,
          ephemeral: true
        });
      }

      user.cooldowns.minigame = now;
      saveDB(db);

      // Studio-themed prompts with 3 distinct choices and Track payouts
      const scenarios = [
        {
          prompt: '🎧 **Late-Night Studio Session!** The beat is almost done, what’s your next move?',
          options: [
            { label: 'Drop a surprise rap verse', tracks: 200, outcome: '🔥 Absolute heat! The demo goes viral in the studio.' },
            { label: 'Layer smooth vocal harmonies', tracks: 125, outcome: '✨ Clean and polished! The bridge sounds heavenly.' },
            { label: 'Save the project & grab iced coffee', tracks: 60, outcome: '☕ Smart move—no unsaved crashes tonight!' }
          ]
        },
        {
          prompt: '📸 **Photocard Shoot Day!** Which concept do you pick for the next album drop?',
          options: [
            { label: 'Neon rooftop midnight shoot', tracks: 180, outcome: '🌃 Iconic shots! Fans are already trading for it.' },
            { label: 'Cozy retro film camera set', tracks: 130, outcome: '🎞️ Warm, nostalgic vibes—total fan favorite.' },
            { label: 'Clean minimalist studio backdrop', tracks: 75, outcome: '🤍 Classic and sharp—never goes out of style.' }
          ]
        },
        {
          prompt: '🎛️ **Mixing the Title Track!** How do you finish the final master?',
          options: [
            { label: 'Boost the 808 bass & synth drop', tracks: 220, outcome: '🔊 Speakers shaking! Instant chart-topper energy.' },
            { label: 'Balance vocals & acoustic guitar', tracks: 140, outcome: '🎸 Emotional perfection—goosebumps on every chorus.' },
            { label: 'Keep the raw demo rough cut', tracks: 50, outcome: '📼 Lo-fi charm—short, sweet, and authentic.' }
          ]
        },
        {
          prompt: '🎤 **Encore Stage!** The crowd is chanting for one more song—what do you do?',
          options: [
            { label: 'Perform an unreleased demo track', tracks: 250, outcome: '🚨 The arena loses its mind! Instant legendary moment.' },
            { label: 'Run a high-energy dance break', tracks: 150, outcome: '💃 Crowd energy hits 100%!' },
            { label: 'Sing an acoustic fan-chant version', tracks: 90, outcome: '💖 Wholesome and unforgettable.' }
          ]
        },
        {
          prompt: '📦 **Mystery Merch Box!** A crate arrives at Chris’ Studio—which one do you open?',
          options: [
            { label: 'Gold-stamped Platinum Case', tracks: 200, outcome: '🏆 Jackpot! Packed with rare studio royalties.' },
            { label: 'Silver-taped Demo Box', tracks: 110, outcome: '💿 Solid haul of fresh studio Tracks!' },
            { label: 'Sticker-covered Starter Pack', tracks: 65, outcome: '🎟️ A neat stash of bonus Tracks!' }
          ]
        }
      ];

      const chosenScenario = scenarios[Math.floor(Math.random() * scenarios.length)];
      // Shuffle the 3 options
      const shuffledOptions = [...chosenScenario.options].sort(() => Math.random() - 0.5);
      const gameId = `${interaction.id}`;

      const buildRow = (disabled = false, pickedIdx = -1) =>
        new ActionRowBuilder().addComponents(
          shuffledOptions.map((opt, idx) =>
            new ButtonBuilder()
              .setCustomId(`mg_${gameId}_${idx}`)
              .setLabel(opt.label)
              .setStyle(
                pickedIdx === idx
                  ? ButtonStyle.Success
                  : ButtonStyle.Primary
              )
              .setDisabled(disabled)
          )
        );

      const embed = new EmbedBuilder()
        .setTitle('🎹 Studio Minigame')
        .setDescription(
          `${chosenScenario.prompt}\n\n` +
          `Pick **one** of the 3 options below to earn **Tracks**! *(20 seconds)*`
        )
        .setColor(0x111184);

      const msg = await interaction.reply({
        embeds: [embed],
        components: [buildRow(false)],
        fetchReply: true
      });

      const collector = msg.createMessageComponentCollector({
        filter: btnInt => btnInt.user.id === interaction.user.id,
        max: 1,
        time: 20_000
      });

      collector.on('collect', async btnInt => {
        const pickedIndex = Number(btnInt.customId.split('_').pop());
        const selected = shuffledOptions[pickedIndex];

        const freshDb = loadDB();
        const player = getUser(freshDb, interaction.user.id);
        player.balance = (player.balance || 0) + selected.tracks;
        saveDB(freshDb);

        const resultEmbed = new EmbedBuilder()
          .setTitle('🎹 Studio Minigame — Complete!')
          .setDescription(
            `${chosenScenario.prompt}\n\n` +
            `**You chose:** ${selected.label}\n` +
            `${selected.outcome}\n\n` +
            `💰 **Reward:** **+${selected.tracks} Tracks** *(New Balance: ${player.balance.toLocaleString()} Tracks)*`
          )
          .setColor(0x111184);

        await btnInt.update({
          embeds: [resultEmbed],
          components: [buildRow(true, pickedIndex)]
        });
      });

      collector.on('end', async collected => {
        if (collected.size > 0) return;

        const timeoutEmbed = new EmbedBuilder()
          .setTitle('⏰ Time’s Up!')
          .setDescription(
            `${chosenScenario.prompt}\n\n` +
            `You didn’t pick an option in time—no ${CURRENCY_NAME} were awarded.`
          )
          .setColor(0xe74c3c);

        await interaction.editReply({
          embeds: [timeoutEmbed],
          components: [buildRow(true)]
        }).catch(() => {});
      });

      return;
    }
    if (interaction.commandName === 'produce') {
      const db = loadDB();
      const user = getUser(db, interaction.user.id);
      const now = Date.now();

      const timeLeft = COOLDOWNS.produce - (now - (user.cooldowns.produce || 0));
      if (timeLeft > 0) {
        return interaction.reply({
          content: `⏳ Your studio equipment is cooling down! Come back ${formatDiscordCountdown(timeLeft)} to produce again.`,
          ephemeral: true
        });
      }

      // Random reward between 100 and 1500 Tracks (adjust anytime!)
      const minReward = 100;
      const maxReward = 1500;
      const earned = Math.floor(Math.random() * (maxReward - minReward + 1)) + minReward;

      const studioPrompts = [
        "you and Chan layered heavy 808s and synth leads on a late-night demo track",
        'Chris recorded crisp vocal harmonies and polished the final master',
        'CB97 chopped up a sample and built an energetic chorus drop',
        'mixed a moody R&B beat in the studio with 3RACHA',
        'you helped Chan write a catchy bridge and finalized the guide vocal'
      ];
      const action = studioPrompts[Math.floor(Math.random() * studioPrompts.length)];
      const displayName = interaction.member?.displayName || interaction.user.displayName;

      user.balance += earned;
      user.cooldowns.produce = now;
      user.reminders.notified.produce = false;
      user.reminders.channelId = interaction.channelId;
      saveDB(db);

      const embed = new EmbedBuilder()
        .setTitle('🎛️ Studio Session Complete!')
        .setDescription(
          `**${displayName}** ${action} and earned **+${earned} ${CURRENCY_NAME}**!\n\n` +
          `**Current Balance:** **${user.balance} ${CURRENCY_NAME}**`
        )
        .setColor(0xffffff)
        .setFooter({ text: 'Come back in 30 minutes for your next session!' });

      return interaction.reply({ embeds: [embed] });
    }
    if (interaction.commandName === 'collection') {
      await interaction.deferReply();

      const db = loadDB();
      const user = getUser(db, interaction.user.id);

      const groupFilter = interaction.options.getString('group')?.toLowerCase();
      const idolFilter = interaction.options.getString('idol')?.toLowerCase();
      const rarityFilter = interaction.options.getString('rarity');
      const eventFilter = interaction.options.getString('event')?.toLowerCase();

      const matchingPool = cards.filter(card => {
        if (!card) return false;
        if (groupFilter && !card.group.toLowerCase().includes(groupFilter)) return false;
        if (idolFilter && !card.idol.toLowerCase().includes(idolFilter)) return false;
        if (rarityFilter && card.rarity !== rarityFilter) return false;
        if (eventFilter) {
          if (!card.event) return false;
          if (eventFilter !== 'any' && !card.event.toLowerCase().includes(eventFilter)) return false;
        }
        return true;
      });

      if (matchingPool.length === 0) {
        return interaction.editReply('🔍 No cards exist in the bot matching those filters.');
      }

      const ownedIds = new Set(user.cards.filter(Boolean).map(c => c.id));
      const collectionItems = matchingPool.map(card => ({
        card,
        isOwned: ownedIds.has(card.id)
      }));

      const ownedCount = collectionItems.filter(item => item.isOwned).length;
      const displayName = interaction.member?.displayName || interaction.user.displayName;

      activeCollections.set(interaction.user.id, {
        username: displayName,
        items: collectionItems,
        ownedCount
      });

      const pagePayload = await buildCollectionPage(displayName, interaction.user.id, collectionItems, ownedCount, 0);
      return interaction.editReply(pagePayload);
    }
    if (interaction.commandName === 'bank') {
      const db = loadDB();
      const user = getUser(db, interaction.user.id);

      const embed = new EmbedBuilder()
        .setTitle(`🎧 ${(interaction.member?.displayName || interaction.user.displayName)}'s Bank`)
        .setDescription(`You currently have **${user.balance} ${CURRENCY_NAME}**.`)
        .setColor(0xffffff);

      return interaction.reply({ embeds: [embed] });
    }
        // /PROFILE (View, Bio, Favorite Card)
    if (interaction.commandName === 'profile') {
      const db = loadDB();
      const sub = interaction.options.getSubcommand();

      // --- SET BIO ---
      if (sub === 'bio') {
        const user = getUser(db, interaction.user.id);
        const bioText = interaction.options.getString('text').trim();
        user.bio = bioText;
        saveDB(db);

        return interaction.reply({
          content: `📝 **Profile bio updated!**\n> "${bioText}"`,
          ephemeral: true
        });
      }

      // --- SET FAVORITE CARD ---
      if (sub === 'favorite') {
        const user = getUser(db, interaction.user.id);
        const inputId = interaction.options.getString('card_id').trim();

        // Check that the player owns this card
        const ownedMatch = user.cards.find(c => c && c.id.toLowerCase() === inputId.toLowerCase());
        if (!ownedMatch) {
          return interaction.reply({
            content: `❌ You don't own a card with ID \`${inputId}\`! Check your \`/inventory\` or \`/view owned\` first.`,
            ephemeral: true
          });
        }

        user.favoriteCard = ownedMatch.id;
        saveDB(db);

        return interaction.reply({
          content: `💖 Set your favorite card to **${ownedMatch.idol} (${ownedMatch.group}) — ${ownedMatch.era} [${ownedMatch.rarity}]** (\`${ownedMatch.id}\`)!`,
          ephemeral: true
        });
      }

      // --- VIEW PROFILE ---
      if (sub === 'view') {
        await interaction.deferReply();

        const targetUser = interaction.options.getUser('user') || interaction.user;
        const targetMember = interaction.options.getMember('user') || (targetUser.id === interaction.user.id ? interaction.member : null);
        const displayName = targetMember?.displayName || targetUser.displayName;

        const profileData = getUser(db, targetUser.id);
        const validCards = profileData.cards.filter(Boolean);
        const totalCards = validCards.length;
        const uniqueCards = new Set(validCards.map(c => c.id)).size;

        // Resolve favorite card details + thumbnail if set
        let favText = '*None set yet* (`/profile favorite`)';
        const files = [];

        if (profileData.favoriteCard) {
          const favObj = cards.find(c => c.id === profileData.favoriteCard);
          if (favObj) {
            favText = `**${favObj.idol}** (${favObj.group}) — *${favObj.era}* **[${favObj.rarity}]** (\`${favObj.id}\`)`;
            try {
              const imgSource = await loadCardImageSource(favObj.image);
              const favThumb = await sharp(imgSource)
                .resize(260, 353, { fit: 'fill' })
                .webp({ quality: 85 })
                .toBuffer();
              files.push(new AttachmentBuilder(favThumb, { name: 'favcard.webp' }));
            } catch (err) {
              console.error('Could not load favorite card image:', err.message);
            }
          }
        }

        const embed = new EmbedBuilder()
          .setTitle(`🎧 ${displayName}'s Studio Profile`)
          .setThumbnail(targetUser.displayAvatarURL({ size: 256 }))
          .setDescription(
            `**Bio:** ${profileData.bio ? `"${profileData.bio}"` : '*No bio set yet*'}\n\n` +
            `**💖 Favorite Card:**\n${favText}\n\n` +
            `**🎴 Cards Collected:** **${totalCards}** total (**${uniqueCards} / ${cards.length}** unique)\n` +
            `**🎵 ${CURRENCY_NAME}:** **${profileData.balance}**`
          )
          .setColor(0xffffff);

        if (files.length > 0) {
          embed.setImage('attachment://favcard.webp');
        }

        return interaction.editReply({ embeds: [embed], files });
      }
    }

    // /DAILY, /WEEKLY, /MONTHLY
    if (['daily', 'weekly', 'monthly'].includes(interaction.commandName)) {
      const rewardConfig = {
        daily:   { tracks: 100,  cardCount: 1, label: 'Daily' },
        weekly:  { tracks: 500,  cardCount: 3, label: 'Weekly' },
        monthly: { tracks: 1500, cardCount: 6, label: 'Monthly' }
      };

      const cmd = interaction.commandName;
      const cfg = rewardConfig[cmd];
      const db = loadDB();
      const user = getUser(db, interaction.user.id);
      const now = Date.now();
      const timeLeft = [cmd] - (now - (user.cooldowns[cmd] || 0));

      if (timeLeft > 0) {
        return interaction.reply({
          content: `⏳ Your **${cfg.label}** reward is on cooldown! Come back ${formatDiscordCountdown(timeLeft)}.`,
          ephemeral: true
        });
      }

           const pulledCards = [];
      for (let i = 0; i < cfg.cardCount; i++) {
        const card = getRandomCard(user);
        if (card) {
          pulledCards.push(card);
          user.cards.push(card);
        }
      }

      user.balance += cfg.tracks;
      user.cooldowns[cmd] = now;
      user.reminders.notified[cmd] = false;
      user.reminders.channelId = interaction.channelId;
      saveDB(db);

      const cardLines = pulledCards
        .map((c, i) => `**${i + 1}.** ${c.idol} (${c.group}) — *${c.era}* **[${c.rarity}]**`)
        .join('\n');

      const embed = new EmbedBuilder()
        .setTitle(`🎁 ${cfg.label} Reward Claimed!`)
        .setDescription(
          `**+${cfg.tracks} ${CURRENCY_NAME}** *(Balance: ${user.balance})*\n\n` +
          `**🎴 Cards Obtained (${cfg.cardCount}):**\n${cardLines}`
        )
        .setColor(0xffffff);

      return interaction.reply({ embeds: [embed] });
    }
    if (interaction.commandName === 'reset-cooldowns') {
      if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.reply({ content: '🚫 Only server staff can use this command.', ephemeral: true });
      }

      const db = loadDB();
      const targetUser = interaction.options.getUser('user');
      const choice = interaction.options.getString('command') || 'all';
      const targetProfile = getUser(db, targetUser.id);

      if (choice === 'all') {
        targetProfile.cooldowns = {};
        saveDB(db);
        return interaction.reply({
          content: `✅ Reset **all cooldowns** for **${targetUser.username}**.`,
          ephemeral: true
        });
      }

      delete targetProfile.cooldowns[choice];
      saveDB(db);
      return interaction.reply({
        content: `✅ Reset the **/${choice}** cooldown for **${targetUser.username}**.`,
        ephemeral: true
      });
    }
    if (interaction.commandName === 'inventory') {
      await interaction.deferReply();

      const db = loadDB();
      const user = getUser(db, interaction.user.id);

      if (user.cards.length === 0) {
        return interaction.editReply('Your binder is empty! Use `/drop` or `/shop` to get cards.');
      }

      const groupFilter = interaction.options.getString('group')?.toLowerCase();
      const idolFilter = interaction.options.getString('idol')?.toLowerCase();
      const rarityFilter = interaction.options.getString('rarity');
      const eventFilter = interaction.options.getString('event')?.toLowerCase();

      // Filter first, then stack duplicates 
      const stackedMap = new Map();
      for (const card of user.cards) {
        if (!card) continue;
        if (groupFilter && !card.group.toLowerCase().includes(groupFilter)) continue;
        if (idolFilter && !card.idol.toLowerCase().includes(idolFilter)) continue;
        if (rarityFilter && card.rarity !== rarityFilter) continue;
        if (eventFilter) {
          if (!card.event) continue;
          if (eventFilter !== 'any' && !card.event.toLowerCase().includes(eventFilter)) continue;
        }

        if (stackedMap.has(card.id)) {
          stackedMap.get(card.id).count += 1;
        } else {
          stackedMap.set(card.id, { card, count: 1 });
        }
      }

      const stackedCards = Array.from(stackedMap.values());

      if (stackedCards.length === 0) {
        return interaction.editReply('🔍 No cards in your binder matched those filters.');
      }

      const totalOwnedCount = stackedCards.reduce((sum, item) => sum + item.count, 0);
      const displayName = interaction.member?.displayName || interaction.user.displayName;

      // Save stacked list in memory for ◀️ Prev and Next ▶️ buttons
      activeInventories.set(interaction.user.id, {
        username: displayName,
        cards: stackedCards,
        totalOwnedCount
      });

      const pagePayload = await buildInventoryPage(displayName, interaction.user.id, stackedCards, totalOwnedCount, 0);
      return interaction.editReply(pagePayload);
    }

    // /MUSIC-SHOP
    if (interaction.commandName === 'music-shop') {
      const db = loadDB();
      const activeEvent = db.activeEvent || { active: false, name: 'None' };
      const eventStatus = activeEvent.active
        ? `🟢 **ACTIVE EVENT:** ${activeEvent.name}`
        : `🔴 **No Active Event** *(Event items locked until an event starts)*`;
      const bdayStatus = activeBirthday.active
        ? `🎂 **ACTIVE BIRTHDAY DROPS:** ${activeBirthday.month}`
        : `⚪️ **No Active Birthday Drops** (Birthday Livestream card locked)*`;

      const embed = new EmbedBuilder()
        .setTitle(`🛒 ${CURRENCY_NAME} Shop`)
        .setDescription(
          `${eventStatus}\n${bdayStatus}Use \`/buy\` to purchase items!\n\n` +
          `**🎴 Specific Cards (Use \`/buy item:Specific Card target:<Card Code>\`)**\n` +
          `• **REC Card:** ${SHOP_PRICES.REC} ${CURRENCY_NAME}\n` +
          `• **DRAFT Card:** ${SHOP_PRICES.DRAFT} ${CURRENCY_NAME}\n` +
          `• **DEMO Card:** ${SHOP_PRICES.DEMO} ${CURRENCY_NAME}\n` +
          `• **PLATINUM Card:** ${SHOP_PRICES.PLATINUM.toLocaleString()} ${CURRENCY_NAME}\n\n` +
          `**🎲 Random Limited Cards**\n` +
          `• **Random Birthday Livestream Cards:** ${SHOP_PRICES.bday_card.toLocaleString()} ${CURRENCY_NAME} *(Active BD month only)*\n` +
          `• **Random Event Cards:** ${SHOP_PRICES.event_card.toLocaleString()} ${CURRENCY_NAME} *(Active event only)*\n\n` +
          `**⚡ Drop Rate Power-Ups (Lasts 5 Drops)**\n` +
          `• **${BOOST_NAMES.boost_group} (3x Rate):** ${SHOP_PRICES.boost_group} ${CURRENCY_NAME}\n` +
          `• **${BOOST_NAMES.boost_idol} (4x Rate):** ${SHOP_PRICES.boost_idol} ${CURRENCY_NAME}\n` +
          `• **${BOOST_NAMES.boost_event} (2x Rate):** ${SHOP_PRICES.boost_event} ${CURRENCY_NAME} *(Active event only)*\n\n` +
          `**📦 Card Boxes**\n` +
          `• **${BOX_NAMES.box_random5}:** ${SHOP_PRICES.box_random5} ${CURRENCY_NAME}\n` +
          `• **${BOX_NAMES.box_group5}:** ${SHOP_PRICES.box_group5} ${CURRENCY_NAME}\n` +
          `• **${BOX_NAMES.box_idol5}:** ${SHOP_PRICES.box_idol5} ${CURRENCY_NAME}\n` +
          `• **${BOX_NAMES.box_bday3}:** ${SHOP_PRICES.box_bday3} ${CURRENCY_NAME}\n` +
          `• **${BOX_NAMES.box_event2}:** ${SHOP_PRICES.box_event2} ${CURRENCY_NAME} *(Active event only)*`
        )
        .setColor(0xffffff);

      return interaction.reply({ embeds: [embed] });
    }

    // /BUY
    if (interaction.commandName === 'buy') {
      const db = loadDB();
      const user = getUser(db, interaction.user.id);
      const activeEvent = db.activeEvent || {active: false, name: 'None'};
      const activeBirthday = db.activeBirthday || {active: false, month: 'None' };
      const item = interaction.options.getString('item');
      const target = interaction.options.getString('target')?.trim();
     
      let rewardSummary = '';

  if (item === 'specific_card') {
        if (!target) {
          return interaction.reply({
            content: '⚠️ Please enter the **Card Code** in the `target` option (e.g., `/buy item:Specific Card target:SKZBCRE.01`)!',
            ephemeral: true
          });
        }

        const chosenCard = cards.find(c => c.id.toLowerCase() === target.toLowerCase());
        if (!chosenCard) {
          return interaction.reply({
            content: `❌ Couldn't find any card with \`${target}\`. Check Card sheet, \`/missing\` or \`/collection\` for exact card codes!`,
            ephemeral: true
          });
        }

        const rarityUpper = (chosenCard.rarity || '').toUpperCase();
        const allowedSpecificRarities = ['REC', 'DRAFT', 'DEMO', 'PLATINUM'];
        if (
          !allowedSpecificRarities.includes(rarityUpper) ||
          chosenCard.droppable === false ||
          Boolean(chosenCard.event) ||
          Boolean(chosenCard.birthday)
        ) {
          return interaction.reply({
            content: `🚫 Only **REC, DRAFT, DEMO, and PLATINUM** cards can be purchased by Card Code!`,
            ephemeral: true
          });
        }

        const cardPrice = SHOP_PRICES[rarityUpper];
        if (user.balance < cardPrice) {
          return interaction.reply({
            content: `❌ **${chosenCard.idol} (${chosenCard.group}) [${chosenCard.rarity}]** costs **${cardPrice.toLocaleString()} ${CURRENCY_NAME}**, but you only have **${user.balance.toLocaleString()} ${CURRENCY_NAME}**.`,
            ephemeral: true
          });
        }

        user.balance -= cardPrice;
        user.cards.push(chosenCard);
        rewardSummary = `🎴 Purchased **${chosenCard.idol} (${chosenCard.group}) - ${chosenCard.era} [${chosenCard.rarity}]** (\`${chosenCard.id}\`) for **${cardPrice.toLocaleString()} ${CURRENCY_NAME}**!`;
      }

      // handle random bday card
      else if (item === 'bday_card') {
        const price = SHOP_PRICES.bday_card;
        if (!activeBirthday.active) {
          return interaction.reply({
            content: '🎂 Birthday Livestream cards can only be bought while Birthday Drops are active!',
            ephemeral: true
          });
        }
        if (user.balance < price) {
          return interaction.reply({
            content: `❌ You need **${price.toLocaleString()} ${CURRENCY_NAME}**, but you only have **${user.balance.toLocaleString()} ${CURRENCY_NAME}**.`,
            ephemeral: true
          });
        }

        const targetMonth = (activeBirthday.month || '').trim().toLowerCase();
        const pool = cards.filter(c => {
          if (c.droppable === false) return false;
          if ((c.rarity || '').toUpperCase() !== 'BIRTHDAY_LIVESTREAM') return false;
          if (!targetMonth || targetMonth === 'all' || targetMonth === 'any') return true;
          const cardTag = `${c.event || ''} ${c.era || ''}`.trim().toLowerCase();
          return cardTag.includes(targetMonth);
        });

        if (pool.length === 0) {
          return interaction.reply({
            content: `🎂 No Birthday Livestream cards found for **${activeBirthday.month}**!`,
            ephemeral: true
          });
        }

        const wonCard = getRandomCard(null, pool);
        user.balance -= price;
        user.cards.push(wonCard);
        rewardSummary = `🎂 Birthday Pull: **${wonCard.idol} (${wonCard.group}) — ${wonCard.era} [${wonCard.rarity}]**!`;
      }

      // handle random event card
      else if (item === 'event_card') {
        const price = SHOP_PRICES.event_card;
        if (!activeEvent.active) {
          return interaction.reply({
            content: '🚫 Event cards can only be bought while an event is active!',
            ephemeral: true
          });
        }
        if (user.balance < price) {
          return interaction.reply({
            content: `❌ You need **${price.toLocaleString()} ${CURRENCY_NAME}**, but you only have **${user.balance.toLocaleString()} ${CURRENCY_NAME}**.`,
            ephemeral: true
          });
        }

        const pool = cards.filter(
          c =>
            c.droppable !== false &&
            (c.rarity || '').toUpperCase() === 'BONUS_TRACK' &&
            (c.event || c.era || '').trim().toLowerCase() === activeEvent.name.trim().toLowerCase()
        );
        if (pool.length === 0) {
          return interaction.reply({
            content: `No cards found for event **${activeEvent.name}**!`,
            ephemeral: true
          });
        }

        const wonCard = getRandomCard(null, pool);
        user.balance -= price;
        user.cards.push(wonCard);
        rewardSummary = `🎉 Event Pull: **${wonCard.idol} (${wonCard.group}) — ${wonCard.era} [${wonCard.rarity}]**!`;
      }

      // --- HANDLE POWER-UPS & BOXES ---
      else {
        const price = SHOP_PRICES[item];

        // Check active event for event items
        if (['box_event2', 'boost_event'].includes(item) && !activeEvent.active) {
          return interaction.reply({ content: '🚫 Event boosts and Event boxes can only be bought while an event is active!', ephemeral: true });
        }

        // Check target name for Group/Idol items
        if (['boost_group', 'boost_idol', 'box_group5', 'box_idol5'].includes(item) && !target) {
          return interaction.reply({ content: '⚠️ Please enter a **group** or **idol** name in the `target` option!', ephemeral: true });
        }

        // Check Tracks balance
        if (user.balance < price) {
          return interaction.reply({
            content: `❌ You need **${price.toLocaleString()} ${CURRENCY_NAME}**, but you only have **${user.balance.toLocaleString()} ${CURRENCY_NAME}**.`,
            ephemeral: true
          });
        }

        // --- HANDLE POWER-UPS (Store in player's bag for /use-boost) ---
        if (item.startsWith('boost_')) {
          if (item === 'boost_group' || item === 'boost_idol') {
            const type = item === 'boost_group' ? 'group' : 'idol';
            const exists = cards.some(c => c[type].toLowerCase() === target.toLowerCase());
            if (!exists) {
              return interaction.reply({ content: `❌ Couldn't find any cards matching ${type} **"${target}"**.`, ephemeral: true });
            }
          }

          user.balance -= price;
          user.bag.push({
            type: 'boost',
            itemKey: item,
            name: BOOST_NAMES[item],
            target: target || null
          });
          rewardSummary = `🎒 Added **${BOOST_NAMES[item]}**${target ? ` (**${target}**)` : ''} to your bag! Use \`/use-boost\` whenever you're ready to activate it.`;
        }

        // --- HANDLE BOXES (Store in player's bag for /open-box) ---
        else if (item.startsWith('box_')) {
          if (item === 'box_group5') {
            const pool = cards.filter(c => c.group.toLowerCase() === target.toLowerCase());
            if (pool.length === 0) return interaction.reply({ content: `❌ No cards found for group **"${target}"**.`, ephemeral: true });
          } else if (item === 'box_idol5') {
            const pool = cards.filter(c => c.idol.toLowerCase() === target.toLowerCase());
            if (pool.length === 0) return interaction.reply({ content: `❌ No cards found for idol **"${target}"**.`, ephemeral: true });
          } else if (item === 'box_bday3') {
            const pool = cards.filter(
              c =>
                c.rarity === 'BIRTHDAY_LIVESTREAM' ||
                c.rarity === 'EXECUTIVE_SPECIAL' ||
                c.birthday === true
            );
            if (pool.length === 0) return interaction.reply({ content: '🎂 No birthday cards are in the card pool yet!', ephemeral: true });
          } else if (item === 'box_event2') {
            const pool = cards.filter(
              c =>
                (c.rarity || '').toUpperCase() === 'BONUS_TRACK' &&
                (c.event || c.era || '').trim().toLowerCase() === activeEvent.name.trim().toLowerCase()
            );
            if (pool.length === 0) return interaction.reply({ content: `🎉 No event cards found for **${activeEvent.name}**!`, ephemeral: true });
          }

          user.balance -= price;
          user.bag.push({
            type: 'box',
            itemKey: item,
            name: BOX_NAMES[item],
            target: target || null
          });
          rewardSummary = `🎒 Added **${BOX_NAMES[item]}**${target ? ` (**${target}**)` : ''} to your bag! Use \`/open-box\` whenever you're ready to open it.`;
        }
      }
      saveDB(db);

      const embed = new EmbedBuilder()
        .setTitle('🛍️ Purchase Successful!')
        .setDescription(`${rewardSummary}\n\n**Remaining Balance:** ${user.balance.toLocaleString()} ${CURRENCY_NAME}`)
        .setColor(0xffffff);
      return interaction.reply({ embeds: [embed] });
    }

    // /VIEW (Owned or Missing cards at full 806x1095 resolution)
    if (interaction.commandName === 'view') {
      await interaction.deferReply();
      const db = loadDB();
      const user = getUser(db, interaction.user.id);
      const sub = interaction.options.getSubcommand();
      let cardToView = null;
      let statusLabel = '';

      if (sub === 'owned') {
        const requestedCode = interaction.options.getString('code');
        const matchingCopies = user.cards.filter(
          c => c && c.id.toLowerCase() === requestedCode.toLowerCase()
        );

        if (matchingCopies.length === 0) {
          return interaction.editReply(
            `❌ You don't own a card with code \`${requestedCode}\` in you inventory`
          );
        }

        cardToView = matchingCopies[0];
        statusLabel =
          matchingCopies > 1
            ? `Owned • ${matchingCopies.length} Copies in Binder`
            : 'Owned • In Binder';
} else if (sub === 'missing') {
          const ownedIds = new Set(user.cards.filter(Boolean).map(c => c.id));
          let missingCards = cards.filter(c => c && !ownedIds.has(c.id));

          if (missingCards.length === 0) {
            return interaction.editReply('🏆 You already own every single card in the bot!');
          }

          const groupFilter = interaction.options.getString('group')?.toLowerCase();
          const idolFilter = interaction.options.getString('idol')?.toLowerCase();
          const rarityFilter = interaction.options.getString('rarity');
          const requestedId = interaction.options.getString('card_id')?.trim();

          if (groupFilter) missingCards = missingCards.filter(c => c.group.toLowerCase().includes(groupFilter));
          if (idolFilter) missingCards = missingCards.filter(c => c.idol.toLowerCase().includes(idolFilter));
          if (rarityFilter) missingCards = missingCards.filter(c => c.rarity === rarityFilter);

          if (missingCards.length === 0) {
            return interaction.editReply('🔍 You are not missing any cards matching those filters!');
          }

          let startIndex = 0;
          if (requestedId) {
            const foundIdx = missingCards.findIndex(c => c.id.toLowerCase() === requestedId.toLowerCase());
            if (foundIdx === -1) {
              return interaction.editReply(`❌ Either \`${requestedId}\` doesn't exist in \`cards.js\` or you already own it!`);
            }
            startIndex = foundIdx;
          }

          // Save session in memory so ◀️ Prev and Next ▶️ can flip through every missing card
          activeMissingViews.set(interaction.user.id, missingCards);

          const pagePayload = await buildMissingViewPage(interaction.user.id, missingCards, startIndex);
          return interaction.editReply(pagePayload);
        }
      try {
          const imgSource = await loadCardImageSource(cardToView.image);
        const fullBuffer = await sharp(imgSource)
          .resize(806, 1095, { fit: 'fill' })
          .webp({ quality: 90 })
          .toBuffer();

        const attachment = new AttachmentBuilder(fullBuffer, { name: 'card.webp' });
        const embed = new EmbedBuilder()
          .setTitle(`${cardToView.idol} — ${cardToView.group}`)
          .setDescription(
            `**Era:** ${cardToView.era}\n` +
            `**Rarity:** ${cardToView.rarity}\n` +
            `**Card ID:** \`${cardToView.id}\``
          )
          .setImage('attachment://card.webp')
          .setColor(sub === 'owned' ? 0x9b59b6 : 0x95a5a6)
          .setFooter({ text: statusLabel });

        return interaction.editReply({ embeds: [embed], files: [attachment] });
      } catch (err) {
        console.error('Error loading image in /view:', cardToView.image, err);
        if (interaction.defered || interaction.replied){       
       return interaction.editReply(`⚠️ Found **${cardToView.idol}** (\`${cardToView.id}\`), but its image file (\`${cardToView.image}\`) could not be loaded on the server.`);
      }
    }  
  }
    if (interaction.commandName === 'give-tracks') {
      await interaction.deferReply({ephemeral: true});
      if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.editReply({ content: '🚫 Only server staff can use this command.', ephemeral: true });
      }

      const db = loadDB();
      const targetUser = interaction.options.getUser('user');
      const amount = interaction.options.getInteger('amount');
      const targetProfile = getUser(db, targetUser.id);

      targetProfile.balance += amount;
      saveDB(db);

      return interaction.editReply({
        content: `✅ Gave **${amount} ${CURRENCY_NAME}** to **${targetUser.username}** (New Balance: **${targetProfile.balance} ${CURRENCY_NAME}**).`
      });
    }
// /TRADE
    if (interaction.commandName === 'trade') {
      const db = loadDB();
      const sender = getUser(db, interaction.user.id);
      const targetUser = interaction.options.getUser('user');
      const yourCode = interaction.options.getString('your_card').trim().toLowerCase();
      const theirCode = interaction.options.getString('their_card').trim().toLowerCase();

      if (targetUser.id === interaction.user.id || targetUser.bot) {
        return interaction.reply({ content: 'You cannot trade with yourself or a bot!', ephemeral: true });
      }

      const receiver = getUser(db, targetUser.id);
      const senderIndex = sender.cards.findIndex(c => c && c.id.toLowerCase() === yourCode);
      const targetIndex = receiver.cards.findIndex(c => c && c.id.toLowerCase() === theirCode);

      if (senderIndex === -1) {
        return interaction.reply({ content: `You don't have a card with code \`${yourCode}\` in your inventory.`, ephemeral: true });
      }
      if (targetIndex === -1) {
        return interaction.reply({ content: `${targetUser.username} doesn't have a card with code \`${theirCode}\`.`, ephemeral: true });
      }

      const offeredCard = sender.cards[senderIndex];
      const requestedCard = receiver.cards[targetIndex];

      const embed = new EmbedBuilder()
        .setTitle('🔄 Photocard Trade Offer')
        .setDescription(
          `**${interaction.member?.displayName || interaction.user.displayName}** offers:\n> ${offeredCard.idol} (${offeredCard.group}) [${offeredCard.rarity}] (\`${offeredCard.id}\`)\n\n` +
          `In exchange for **${targetUser.displayName}**'s:\n> ${requestedCard.idol} (${requestedCard.group}) [${requestedCard.rarity}] (\`${requestedCard.id}\`)`
        )
        .setColor(0xffffff);

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`trade_accept_${interaction.user.id}_${targetUser.id}_${senderIndex}_${targetIndex}`)
          .setLabel('Accept Trade')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`trade_decline_${interaction.user.id}_${targetUser.id}`)
          .setLabel('Decline')
          .setStyle(ButtonStyle.Danger)
      );

      return interaction.reply({ content: `<@${targetUser.id}>`, embeds: [embed], components: [row] });
    }

    // /GIFT
    if (interaction.commandName === 'gift') {
      const recipient = interaction.options.getUser('user');
      const rawCodes = interaction.options.getString('code');
      const requestedCodes = rawCodes
        .split(',')
        .map(c => c.trim().toLowerCase())
     

      if (recipient.id === interaction.user.id || recipient.bot) {
        return interaction.reply({ content: '❌ You cannot gift a card to yourself or a bot.', ephemeral: true });
      }

      if (requestedCodes.lenght === 0) {
        return interaction.reply({ content: '❌ Please enter at least one valid card code.', ephemeral: true});
      }

      const db = loadDB();
      const sender = getUser(db, interaction.user.id);
      const receiver = getUser(db, recipient.id);

      const tempCards = [...sender.cards];
      const giftedCards = [];
      const missingCodes = [];

      for (const code of requestedCodes) {
        const idx = tempCards.findIndex(c => c && c.id.toLowerCase() === code);
        if (idx === -1) {
          missingCodes.push(code);
        } else {
          const [card] = tempCards.splice(idx, 1);
          giftedCards.push(card);
        }
      }

      if (missingCodes.length > 0 ) {
        return interaction.reply({
          content: `❌ You don't own enough copies of: ${missingCodes.map(c => `\`${c}\``).join(', ')} in your inventory.`,
          ephemeral: true
        });
      }

      sender.cards = tempCards;
      receiver.cards.push(...giftedCards);
      saveDB(db);

      const giftedList = giftedCards
      .map(c => `• **${c.idol}** (${c.group}) [${c.rarity}] - \`${c.id}\``)
      .join('\n')

      const embed = new EmbedBuilder()
        .setTitle('🧧 Card Gift Sent!')
        .setDescription(
          `**${interaction.member?.displayName || interaction.user.displayName}** gifted **${giftedCard.idol} (${giftedCard.group}) [${giftedCard.rarity}]** (\`${giftedCard.id}\`) to <@${recipient.id}>!`
        )
        .setColor(0xffffff);

      return interaction.reply({ content: `<@${recipient.id}>`, embeds: [embed] });
    }
   if (interaction.commandName === 'reminders') {
      const db = loadDB();
      const user = getUser(db, interaction.user.id);
      const choice = interaction.options.getString('command');
      const allTypes = ['drop', 'claim', 'produce', 'daily', 'weekly', 'monthly'];

      user.reminders.channelId = interaction.channelId;

      if (choice === 'all') {
        const anyOff = allTypes.some(type => !user.reminders.enabled[type]);
        for (const type of allTypes) {
          user.reminders.enabled[type] = anyOff;
          user.reminders.notified[type] = false;
        }
        saveDB(db);

        return interaction.reply({
          content: anyOff
            ? '🔔 **All cooldown reminders turned ON!** I will DM you whenever `/drop`, `/claim`, `/produce`, `/daily`, `/weekly`, or `/monthly` is ready.'
            : '🔕 **All cooldown reminders turned OFF.**',
          ephemeral: true
        });
      }

      if (choice !== 'status') {
        const newState = !user.reminders.enabled[choice];
        user.reminders.enabled[choice] = newState;
        user.reminders.notified[choice] = false;
        saveDB(db);

        return interaction.reply({
          content: newState
            ? `🔔 **/${choice}** reminder turned **ON**!`
            : `🔕 **/${choice}** reminder turned **OFF**.`,
          ephemeral: true
        });
      }

      // Show current status for all 6 commands
      const statusLines = allTypes.map(type => {
        const isOn = user.reminders.enabled[type];
        return `${isOn ? '🔔' : '🔕'} **/${type}**: ${isOn ? '**ON**' : 'Off'}`;
      });

      const embed = new EmbedBuilder()
        .setTitle(`🔔 ${interaction.member?.displayName || interaction.user.displayName}'s Reminders`)
        .setDescription(statusLines.join('\n'))
        .setColor(0xffffff)
        .setFooter({ text: 'Make sure your server DMs are open to receive reminder messages!' });

      return interaction.reply({ embeds: [embed], ephemeral: true });
    }
     // Use Boost
        if (interaction.commandName === 'use-boost') {
      const db = loadDB();
      const user = getUser(db, interaction.user.id);
      const activeEvent = db.activeEvent || { active: false, name: 'None' };
      const boostKey = interaction.options.getString('boost');
      const overrideTarget = interaction.options.getString('target')?.trim();

      // Check if they already have an active boost running
      const activeLeft = user.boost ? (user.boost.remaining ?? user.boost.dropsLeft ?? 0) : 0;
      if (activeLeft > 0) {
        return interaction.reply({
          content: `⚡ You already have an active boost (**${user.boost.name || user.boost.target}** — **${activeLeft}** drops left)! Finish those drops before activating another one.`,
          ephemeral: true
        });
      }

      // Find the matching boost in their bag
      const bagIndex = user.bag.findIndex(b => b.type === 'boost' && b.itemKey === boostKey);
      if (bagIndex === -1) {
        return interaction.reply({
          content: `❌ You don't have a **${BOOST_NAMES[boostKey]}** in your bag! Buy one from \`/music-shop\` first.`,
          ephemeral: true
        });
      }

      const bagItem = user.bag[bagIndex];
      const chosenTarget = overrideTarget || bagItem.target;

      if ((boostKey === 'boost_group' || boostKey === 'boost_idol') && !chosenTarget) {
        return interaction.reply({
          content: `⚠️ Please specify a **target** (${boostKey === 'boost_group' ? 'group name' : 'idol name'}) when running \`/use-boost\`!`,
          ephemeral: true
        });
      }

      if (boostKey === 'boost_event' && !activeEvent.active) {
        return interaction.reply({
          content: '🔴 You can only activate an Event Boost while an event is active!',
          ephemeral: true
        });
      }

      // Remove 1 boost from bag & activate using BOOST_DURATION
      const shortType = boostKey === 'boost_group' ? 'group' : boostKey === 'boost_idol' ? 'idol' : 'event';
      user.bag.splice(bagIndex, 1);
      user.boost = {
        type: shortType,
        itemKey: boostKey,
        name: BOOST_NAMES[boostKey],
        target: chosenTarget || activeEvent.name,
        multiplier: boostKey === 'boost_idol' ? 4 : boostKey === 'boost_group' ? 3 : 2,
        remaining: BOOST_DURATION,
        dropsLeft: BOOST_DURATION
      };
      saveDB(db);

      return interaction.reply({
        content: `⚡ Activated **${user.boost.name}**${chosenTarget ? ` for **${chosenTarget}**` : ''}! Your rate boost is active for your next **${BOOST_DURATION}** \`/drop\` commands.`
      });
      
    }

    // /OPEN-BOX (Unbox a purchased box from user.bag)
    if (interaction.commandName === 'open-box') {
      const db = loadDB();
      const user = getUser(db, interaction.user.id);
      const activeEvent = db.activeEvent || { active: false, name: 'None'};
      const boxKey = interaction.options.getString('box');
      const overrideTarget = interaction.options.getString('target')?.trim();

      // Find the matching box in their bag
      const bagIndex = user.bag.findIndex(b => b.type === 'box' && b.itemKey === boxKey);
      if (bagIndex === -1) {
        return interaction.reply({
          content: `❌ You don't have a **${BOX_NAMES[boxKey]}** in your bag! Buy one from \`/music-shop\` first.`,
          ephemeral: true
        });
      }

      const bagItem = user.bag[bagIndex];
      const chosenTarget = overrideTarget || bagItem.target;
      let pool = cards;
      let pullCount = 5;

      if (boxKey === 'box_random5') {
        pool = cards;
        pullCount = 5;
      } else if (boxKey === 'box_group5') {
        if (!chosenTarget) {
          return interaction.reply({ content: '⚠️ Please enter a **target** group name to open this box!', ephemeral: true });
        }
        pool = cards.filter(c => c.group.toLowerCase().includes(chosenTarget.toLowerCase()));
        pullCount = 5;
      } else if (boxKey === 'box_idol5') {
        if (!chosenTarget) {
          return interaction.reply({ content: '⚠️ Please enter a **target** idol name to open this box!', ephemeral: true });
        }
        pool = cards.filter(c => c.idol.toLowerCase().includes(chosenTarget.toLowerCase()));
        pullCount = 5;
      } else if (boxKey === 'box_bday3') {
        pool = cards.filter(
          c => 
            c.rarity === 'BIRTHDAY_LIVESTREAM' ||
            c.rarity === 'EXECUTIVE_SPECIAL' ||
            c.birthday === true);
        pullCount = 3;
      } else if (boxKey === 'box_event2') {
        const activeEvent = db.activeEvent || { active: false, name: 'None'};
        if (!activeEvent.active) {
          return interaction.reply({ content: '🔴 You can only open an Event Box while an event is active!', ephemeral: true });
        }
        pool = cards.filter(
          c => 
            (c.rarity || '').toUpperCase() === 'BONUS_TRACK' &&
            (c.event && c.event.toLowerCase() === activeEvent.name.toLowerCase())
            );
        pullCount = 2;
      }

      if (pool.length === 0) {
        return interaction.reply({
          content: `❌ No cards matched that box's pool${chosenTarget ? ` (**${chosenTarget}**)` : ''}! Your box was not consumed.`,
          ephemeral: true
        });
      }

      // Remove 1 box from bag and pull the cards
      user.bag.splice(bagIndex, 1);
      const pulled = [];
      for (let i = 0; i < pullCount; i++) {
        const card = getRandomCard(null, pool);
        if (card) {
          pulled.push(card);
          user.cards.push(card);
        }
      }
      saveDB(db);

      const cardList = pulled
        .map((c, i) => `**${i + 1}.** ${c.idol} (${c.group}) — *${c.era}* **[${c.rarity}]**`)
        .join('\n');

      const embed = new EmbedBuilder()
        .setTitle(`📦 ${BOX_NAMES[boxKey]} Opened!`)
        .setDescription(cardList)
        .setColor(0xffffff);

      return interaction.reply({ embeds: [embed] });
    }
    // /COOLDOWNS
if (interaction.commandName === 'cooldowns') {
  const db = loadDB();
  const user = getUser(db, interaction.user.id);
  const now = Date.now();

  const statusList = Object.entries(COOLDOWNS).map(([name, duration]) => {
    const timeLeft = duration - (now - (user.cooldowns[name] || 0));
    const label = name.charAt(0).toUpperCase() + name.slice(1);
    return timeLeft > 0
      ? `⏳ **/${name}** (${label}): Ready ${formatDiscordCountdown(timeLeft)}`
      : `✅ **/${name}** (${label}): **Ready now!**`;
  });

  const embed = new EmbedBuilder()
    .setTitle(`⏱️ ${(interaction.member?.displayName || interaction.user.displayName)}'s Cooldowns`)
       .setDescription(statusList.join('\n'))
    .setColor(0xffffff);

    return interaction.reply({ embeds: [embed] });
  } 
// STAFF COMMANDS
     // /SET-EVENT
    if (interaction.commandName === 'set-event') {
      const db = loadDB();
      const active = interaction.options.getBoolean('active');
      const name = interaction.options.getString('name') || 'None';

      if (active && (!name || name === 'None')) {
        return interaction.reply({
          content: '⚠️ please enter the **event name** (matching the card **Era**) when turning on event',
          ephemeral: true
        });
       }
      db.activeEvent = active
      ? { active: true, name: name.trim() }
      : { active: false, name: 'None' };
      
    saveDB(db);
      
    return interaction.reply(
        active
          ? `✨ **Event Activated:** **${db.activeEvent.name}** Event Cards Droppable!`
          : `🚫 **Event Ended:** Event cards are no longer Droppable!`
      );
    }
    // SET-BIRTHDAY (Staff Only)
    if (interaction.commandName === 'set-birthday') {
      const db = loadDB();
      const active = interaction.options.getBoolean('active');
      const month = interaction.options.getString('month') || 'all';

      db.activeBirthday = active
        ? { active: true, month: month.trim() }
        : { active: false, month: 'None'};

      saveDB(db);

      const label = 
        month.trim().toLowerCase() === 'all'
          ? 'All Birthday Livestream & Executive Special'
          : `**${db.activeBirthday.month}** Birthday Livestream & Executive Special`;

      return interaction.reply(
        active
          ? `🎂 **Birthday Drops Activated:** ${label} cards are now droppable!`
          : `🚫 **Birthday Drops Ended:** Birthday Livestream & Exectutive Special Cards are no longer droppable!`
      );

    }
    // /ADD-CARD (Staff Only)
    if (interaction.commandName === 'add-card') {
      if (!interaction.member.permissions.has(PermissionFlagsBits.ManageMessages)) {
        return interaction.reply({ content: '🚫 Only server staff can use this command.', ephemeral: true });
      }

      const targetUser = interaction.options.getUser('user');
      const rawInput = interaction.options.getString('card_id');
      const amount = interaction.options.getInteger('amount') ?? 1;
      const requestedIds = rawInput
        .split(/[\s,]+/)
        .map(id => id.trim())
        .filter(Boolean);

      if (requestedIds.length === 0) {
        return interaction.reply({
          content: '❌ Please provide at least one valid Card ID.',
          ephemeral: true
        });
      }

      const addedSummary = [];
      const invalidIds = [];
      let totalAdded = 0;

      const db = loadDB();
      const targetProfile = getUser(db, targetUser.id);

      for (const reqId of requestedIds) {
        const found = cards.find(c => c.id.toLowerCase() === reqId.toLowerCase());
        if (found) {
          for (let i = 0; i < amount; i++) {
            targetProfile.cards.push({ ...found });
          }
          totalAdded += amount;
          addedSummary.push(`• **${found.idol}** (${found.group}) [${found.rarity}] — \`${found.id}\` ×**${amount}**`);
        } else {
          invalidIds.push(reqId);
        }
      }

      if (totalAdded === 0) {
        return interaction.reply({
          content: `❌ None of those Card IDs were found: ${invalidIds.map(id => `\`${id}\``).join(', ')}`,
          ephemeral: true
        });
      }

      saveDB(db);

      const warningLine = invalidIds.length > 0
        ? `\n\n⚠️ **Not found (skipped):** ${invalidIds.map(id => `\`${id}\``).join(', ')}`
        : '';

      return interaction.reply({
        content: `✅ Added **${totalAdded}** card${totalAdded === 1 ? '' : 's'} to **${targetUser.username}**'s inventory:\n${addedSummary.join('\n')}${warningLine}`
      });
    }

    // /REMOVE-CARD (Staff Only)
    if (interaction.commandName === 'remove-card') {
      if (!interaction.member.permissions.has(PermissionFlagsBits.ManageMessages)) {
        return interaction.reply({ content: '🚫 Only server staff can use this command.', ephemeral: true });
      }

      const targetUser = interaction.options.getUser('user');
      const rawCodes = interaction.options.getString('code');
      const amount = interaction.options.getInteger('amount') ?? 1;
      const requestedCodes = rawCodes
        .split(/[\s,]+/)
        .map(c => c.trim().toLowerCase())
        .filter(Boolean);

      if (requestedCodes.length === 0) {
        return interaction.reply({
          content: '❌ Please provide at least one valid card code.',
          ephemeral: true
        });
      }

      const db = loadDB();
      const targetProfile = getUser(db, targetUser.id);
      const removedSummary = [];
      const missingCodes = [];
      let totalRemoved = 0;

      for (const code of requestedCodes) {
        let removedCount = 0;
        let sampleCard = null;

        for (let i = 0; i < amount; i++) {
          const idx = targetProfile.cards.findIndex(c => c && c.id.toLowerCase() === code);
          if (idx === -1) break;
          const [removed] = targetProfile.cards.splice(idx, 1);
          sampleCard = sampleCard || removed;
          removedCount++;
        }

        if (removedCount > 0) {
          totalRemoved += removedCount;
          const shortNote = removedCount < amount ? ` *(only had ${removedCount})*` : '';
          removedSummary.push(
            `• **${sampleCard.idol}** (${sampleCard.group}) [${sampleCard.rarity}] — \`${sampleCard.id}\` ×**${removedCount}**${shortNote}`
          );
        } else {
          missingCodes.push(code);
        }
      }

      if (totalRemoved === 0) {
        return interaction.reply({
          content: `❌ **${targetUser.username}** does not have any of those card codes in their inventory (${missingCodes.map(c => `\`${c}\``).join(', ')}).`,
          ephemeral: true
        });
      }

      saveDB(db);

      const warningLine = missingCodes.length > 0
        ? `\n\n⚠️ **Not in inventory (skipped):** ${missingCodes.map(c => `\`${c}\``).join(', ')}`
        : '';

      return interaction.reply({
        content: `🗑️ Removed **${totalRemoved}** card${totalRemoved === 1 ? '' : 's'} from **${targetUser.username}**'s inventory:\n${removedSummary.join('\n')}${warningLine}`
      });
    }
    // UPLOAD CARD (Staff only)
    if (interaction.commandName === 'upload-card') {
      await interaction.deferReply({ ephemeral: true });

      const attachment = interaction.options.getAttachment('image');
      const id = interaction.options.getString('id').trim();
      const idol = interaction.options.getString('idol').trim();
      const group = interaction.options.getString('group').trim();
      const era = interaction.options.getString('era').trim();
      const rarity = interaction.options.getString('rarity');
      const eventName = interaction.options.getString('event')?.trim() || null;
      const isBirthday = interaction.options.getBoolean('birthday') || false;
      const isDroppable = interaction.options.getBoolean('droppable') ?? true;

      if (!attachment.contentType?.startsWith('image/')) {
        return interaction.editReply('❌ Please attach a valid image file (`.png`, `.jpg`, or `.webp`).');
      }

      if (cards.some(c => c.id.toLowerCase() === id.toLowerCase())) {
        return interaction.editReply(`❌ A card with ID \`${id}\` already exists! Choose a unique Card ID.`);
      }

      const weightMap = { REC: 45, DRAFT: 35, DEMO: 20, PLATINUM: 10, BIRTHDAY_LIVESTREAM: 10, EXECUTIVE_SPECIAL: 10, BONUS_TRACK: 10, VIP_PRESS: 1};

      // Download the attached PNG from Discord immediately while the link is fresh
      const imgRes = await fetch(attachment.url);
      if (!imgRes.ok) {
        return interaction.editReply('❌ Could not download that attached image from Discord—please try again.');
      }
      const rawBuffer = Buffer.from(await imgRes.arrayBuffer());

      // non expiring PNG
      const webpBuffer = await sharp(rawBuffer)
        .resize(806, 1095, { fit: 'fill' })
        .webp({ quality: 85 })
        .toBuffer();

      const permanentImageData = `data:image/webp;base64,${webpBuffer.toString('base64')}`;

      const newCard = {
        id,
        idol,
        group,
        era,
        rarity,
        weight: weightMap[rarity] || 25,
        image: permanentImageData
      };
      if (eventName) newCard.event = eventName;
      if (isBirthday) newCard.birthday = true;
      if (!isDroppable) newCard.droppable = false;
      // add to live card pool immediately
      customCards.push(newCard);
      cards = [...staticCards, ...customCards];

      await BotData.findOneAndUpdate(
        { key: `card_${id}` },
        { data: newCard },
        { upsert: true }
      );

      // Clear caches
      invThumbCache.delete(id);
      bwThumbCache.delete(id);

      const previewEmbed = new EmbedBuilder()
        .setTitle(`✅ Card Uploaded: ${idol} (${group})`)
        .setDescription(
          `**Card ID:** \`${id}\`\n` +
          `**Era:** ${era}\n` +
          `**Rarity:** ${rarity} *(Weight: ${newCard.weight})*` +
          (eventName ? `\n**Event:** 🎉 ${eventName}` : '') +
          (isBirthday ? `\n**Birthday Card:** 🎂 Yes` : '')
        )
        .setThumbnail(attachment.url)
        .setColor(0x111184);

      return interaction.editReply({ embeds: [previewEmbed] });
    }

    // /DELETE-CARD (Staff command to remove an uploaded card)
    if (interaction.commandName === 'delete-card') {
      const targetId = interaction.options.getString('id').trim();
      const idx = customCards.findIndex(c => c.id.toLowerCase() === targetId.toLowerCase());

      if (idx === -1) {
        return interaction.reply({
          content: `❌ Could not find \`${targetId}\` among uploaded cards (cards inside \`cards.js\` must be removed from \`cards.js\`).`,
          ephemeral: true
        });
      }

      const [removed] = customCards.splice(idx, 1);
      cards = [...staticCards, ...customCards];

      await BotData.deleteOne({ key: `card_${removed.id}` });

      const legacyDoc = await BotData.findOne({ key: 'custom_cards' });
      if (legacyDoc && Array.isArray(legacyDoc.data)) {
        const filteredLegacy = legacyDoc.data.filter(c => c.id !== removed.id);
        if (filteredLegacy.length !== legacyDoc.data.length) {
      await BotData.findOneAndUpdate(
        { key: 'custom_cards' },
        { data: filteredLegacy },
        { upsert: true }
      ).catch(err => console.warn ('⚠️ Skipped updating legacy custom_cards:', err.message));
    }
   }
  
      return interaction.reply({
        content: `🗑️ Removed **${removed.idol} (${removed.group})** (\`${removed.id}\`) from the active card pool!`,
        ephemeral: true
      });
    }
    // /STUDIO-DELIVERY (Staff Only)
    if (interaction.commandName === 'studio-delivery') {
      if (!interaction.member.permissions.has(PermissionFlagsBits.ManageMessages)) {
        return interaction.reply({ content: '🚫 Only Studio staff can use this command.', ephemeral: true });
      }

      const CUSTOM_DELIVERY_CHANNEL_ID = '1587006887927480360';

      await interaction.deferReply({ ephemeral: true});

      const recipient = interaction.options.getUser('user');
      const code = interaction.options.getString('code').trim().toLowerCase();
      const tier = interaction.options.getString('tier');
      const customNote = interaction.options.getString('note')?.trim();

      if (recipient.bot) {
        return interaction.editReply('❌ You cannot deliver cards to a bot!')
      }
      
      const targetChannel = await client.channels.fetch(CUSTOM_DELIVERY_CHANNEL_ID).catch(() => null);
      if (!targetChannel || !targetChannel.isTextBased()) {
        return interaction.editReply('❌ Could not find the configured custom delivery channel. Double-check `CUSTOM_DELIVERY_CHANNEL_ID` and bot channel permissions!');
      }

      const card = cards.find(c => c && c.id.toLowerCase() === code);
      if (!card) {
        return interaction.editReply(`❌ Could not find any card with code \`${code}\`. Make sure it was uploaded to the bot.`);
      }
    // ADD CARD TO PLAYER INVENTORY
        const db = loadDB();
        const targetProfile = getUser(db, recipient.id);
        targetProfile.cards.push({ ...card });
        saveDB(db);

    // BUILD CARD IMAGE ATTACHMENT
        const files = [];
        let embedImageUrl = null;
        if (card.image) {
          const imgBuffer = card.image.startsWith('data:image/')
          ? Buffer.from(card.image.split(',')[1], 'base64')
          : card.image;
        files.push(new AttachmentBuilder(imgBuffer, { name: 'custom-delivery.webp' }));
        embedImageUrl = 'attachment://custom-delivery.webp';
      }
      // TEIR EMBEDS
        const tierThemes = {
          early_supporter: {
            title: "🎟️ Chris' Studio - Early STAY Exclusive",
            header: `Thank you for believing and supporting **Chris' Studio** from day one, <@${recipient.id}>! Here is your Custom 💙!!`,
            color: 0x04207A,
            footer: 'Early STAY Custom • Chris’ Studio'
          },
          staff: {
            title: "🎛️ Chris' Studio - Backstage Crew Delivery",
            header: `Huge thank you to <@${recipient.id}> for keeping **Chris' Studio** running behind the Scenes I wouldn't be able to achieve what I have with out you! Here is your Staff Custom 🩵!!`,
            color: 0xBA68E7,
            footer: 'Studio Staff Custom • Chris’ Studio'
          },
          booster: {
            title: "💎 Chris' Studio - Server Booster VIP Drop",
            header: `Thank you for boosting **Chris' Studio**, <@${recipient.id}>! Enjoy this exclusive VIP Custom 🤍!!`,
            color: 0xF70DB9,
            footer: 'Server Booster VIP Custom • Chris’ Studio'
          }
        };

        const theme = tierThemes[tier];

        const deliveryEmbed = new EmbedBuilder()
        .setTitle(theme.title)
        .setDescription(
          `${theme.header}\n\n` +
          `💿 **Idol:** ${card.idol} (${card.group})\n` +
          `🎶 **Era:** ${card.era}\n` +
          `✨ **Rarity:** ${card.rarity}\n` +
          `🔖 **Card Code:** \`${card.id}\`` +
          (customNote ? `\n\n💌 **Studio Note:** *"${customNote}"*` : '')
        )
        .setColor(theme.color)
        .setFooter({ text: theme.footer })
        .setTimestamp();

        if (embedImageUrl) {
          deliveryEmbed.setImage(embedImageUrl);
        }

        await targetChannel.send({
          content: `<@${recipient.id}>`,
          embeds: [deliveryEmbed],
          files
        });

        return interaction.editReply(
          `✅ Delivered **${card.idol} (${card.group})** (\`${card.id}\`) to **${recipient.username}** in <#${targetChannel.id}>!`
          );
        }
    // /SPAWN-CARD (Staff Only)
    if (interaction.commandName === 'spawn-card') {
      if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.reply({ content: '🚫 Only server staff can use `/spawn-card`.', ephemeral: true });
      }
      if (!cards.length) {
        return interaction.reply({ content: '❌ No cards are loaded in the bot yet.', ephemeral: true });
      }

      await interaction.deferReply();

      const rawIds = interaction.options.getString('ids')?.trim();
      let spawnedCards = [];

      if (rawIds) {
        const idTokens = rawIds.split(',').map(s => s.trim()).filter(Boolean);
        for (const token of idTokens) {
          const found = cards.find(c => c.id.toLowerCase() === token.toLowerCase());
          if (!found) {
            return interaction.editReply(`❌ Card ID \`${token}\` was not found!`);
          }
          spawnedCards.push(found);
        }
     
        while (spawnedCards.length < 5) {
          spawnedCards.push(spawnedCards[spawnedCards.length % idTokens.length]);
        }
        spawnedCards = spawnedCards.slice(0, 5);
      } else {
        for (let i = 0; i < 5; i++) {
          spawnedCards.push(cards[Math.floor(Math.random() * cards.length)]);
        }
      }

      // single horizontal strip image
      const cardW = 300;
      const cardH = 408;
      const gap = 16;
      const totalW = cardW * 5 + gap * 4;

      const composites = await Promise.all(
        spawnedCards.map(async (c, i) => {
          const src = await loadCardImageSource(c.image);
          const buf = await sharp(src).resize(cardW, cardH, { fit: 'fill' }).png().toBuffer();
          return { input: buf, left: i * (cardW + gap), top: 0 };
        })
      );

      const stripBuffer = await sharp({
        create: {
          width: totalW,
          height: cardH,
          channels: 4,
          background: { r: 0, g: 0, b: 0, alpha: 0 }
        }
      })
        .composite(composites)
        .png()
        .toBuffer();

      const attachment = new AttachmentBuilder(stripBuffer, { name: 'staff-spawn-5.png' });
      const claimedBy = Array(5).fill(null);
      const spawnId = `${interaction.id}`;

      const buildRow = (expired = false) =>
        new ActionRowBuilder().addComponents(
          spawnedCards.map((c, idx) =>
            new ButtonBuilder()
              .setCustomId(`spawn5_${spawnId}_${idx}`)
              .setLabel(claimedBy[idx] ? `✅ #${idx + 1} Claimed` : `Claim #${idx + 1}`)
              .setStyle(claimedBy[idx] ? ButtonStyle.Success : ButtonStyle.Primary)
              .setDisabled(expired || Boolean(claimedBy[idx]))
          )
        );

      const buildDescription = () =>
        spawnedCards
          .map((c, idx) => {
            const status = claimedBy[idx] ? `Claimed by <@${claimedBy[idx]}>` : '*Available!*';
            return `**#${idx + 1}** — **${c.idol}** (${c.group}) • *${c.era}* **[${c.rarity}]** — ${status}`;
          })
          .join('\n');

      const embed = new EmbedBuilder()
        .setTitle('🎁 Staff Card Drop! (5 Claimable Cards)')
        .setDescription(buildDescription())
        .setImage('attachment://staff-spawn-5.png')
        .setFooter({ text: 'Click a button below to claim a card! Expires in 60 seconds.' })
        .setColor(0x111184);

      const msg = await interaction.editReply({
        embeds: [embed],
        files: [attachment],
        components: [buildRow(false)]
      });

      const collector = msg.createMessageComponentCollector({ time: 60_000 });

      collector.on('collect', async btnInt => {
        const slot = Number(btnInt.customId.split('_').pop());
        if (claimedBy[slot]) {
          return btnInt.reply({ content: `❌ Card **#${slot + 1}** was already claimed!`, ephemeral: true });
        }

        claimedBy[slot] = btnInt.user.id;
        const wonCard = spawnedCards[slot];

        // Save claimed card to main_db
        const db = loadDB();
        const player = getUser(db, btnInt.user.id);
        player.cards.push({ ...wonCard, obtainedAt: Date.now() });
        saveDB(db);

        const allClaimed = claimedBy.every(Boolean);
        if (allClaimed) collector.stop('all_claimed');

        const updatedEmbed = EmbedBuilder.from(embed).setDescription(buildDescription());
        await btnInt.update({
          embeds: [updatedEmbed],
          components: [buildRow(allClaimed)]
        });
      });

      collector.on('end', async (_, reason) => {
        if (reason === 'all_claimed') return;
        const expiredEmbed = EmbedBuilder.from(embed)
          .setFooter({ text: 'This Staff Card Drop has ended.' });
        await interaction.editReply({
          embeds: [expiredEmbed],
          components: [buildRow(true)]
        }).catch(() => {});
      });

      return;
    }
     if (interaction.commandName === 'showcase') {
      if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.reply({ content: '🚫 Only server staff can start a showcase.', ephemeral: true });
      }
      if (!cards.length) {
        return interaction.reply({ content: '❌ No cards are available in the bot yet.', ephemeral: true });
      }

      await interaction.deferReply();

      const requestedId = interaction.options.getString('id')?.trim();
      const durationSec = interaction.options.getInteger('seconds') || 60;

      let prizeCard = requestedId
        ? cards.find(c => c.id.toLowerCase() === requestedId.toLowerCase())
        : cards[Math.floor(Math.random() * cards.length)];

      if (!prizeCard) {
        return interaction.editReply(`❌ Card ID \`${requestedId}\` was not found.`);
      }

      const imgSrc = await loadCardImageSource(prizeCard.image);
      const cardBuffer = await sharp(imgSrc).resize(500, 679, { fit: 'fill' }).png().toBuffer();
      const attachment = new AttachmentBuilder(cardBuffer, { name: 'showcase-card.png' });

      const entrants = new Set();
      const endTimestamp = Math.floor((Date.now() + durationSec * 1000) / 1000);
      const joinBtnId = `showcase_join_${interaction.id}`;

      const buildRow = (disabled = false) =>
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(joinBtnId)
            .setLabel(`🎟️ Join Showcase (${entrants.size})`)
            .setStyle(ButtonStyle.Primary)
            .setDisabled(disabled)
        );

      const embed = new EmbedBuilder()
        .setTitle(`✨ Flash Showcase: ${prizeCard.idol} (${prizeCard.group})`)
        .setDescription(
          `**Card ID:** \`${prizeCard.id}\` • **Era:** ${prizeCard.era} • **[${prizeCard.rarity}]**\n` +
          `Click **Join Showcase** below for a chance to win this card!\n\n` +
          `**Ends:** <t:${endTimestamp}:R>\n` +
          `**Entrants:** 0`
        )
        .setImage('attachment://showcase-card.png')
        .setColor(0x111184);

      const msg = await interaction.editReply({
        embeds: [embed],
        files: [attachment],
        components: [buildRow(false)]
      });

      const collector = msg.createMessageComponentCollector({ time: durationSec * 1000 });

      collector.on('collect', async btnInt => {
        if (entrants.has(btnInt.user.id)) {
          return btnInt.reply({ content: '✅ You are already entered in this Showcase!', ephemeral: true });
        }

        entrants.add(btnInt.user.id);

        const updatedEmbed = EmbedBuilder.from(embed).setDescription(
          `**Card ID:** \`${prizeCard.id}\` • **Era:** ${prizeCard.era} • **[${prizeCard.rarity}]**\n` +
          `Click **Join Showcase** below for a chance to win this card!\n\n` +
          `**Ends:** <t:${endTimestamp}:R>\n` +
          `**Entrants:** ${entrants.size}`
        );

        await btnInt.update({ embeds: [updatedEmbed], components: [buildRow(false)] });
      });

      collector.on('end', async () => {
        const pool = [...entrants];
        if (pool.length === 0) {
          const emptyEmbed = EmbedBuilder.from(embed)
            .setTitle(`✨ Showcase Ended: ${prizeCard.idol}`)
            .setDescription('Nobody joined the Showcase before time ran out!')
            .setColor(0x95a5a6);
          return interaction.editReply({ embeds: [emptyEmbed], components: [buildRow(true)] }).catch(() => {});
        }

        const winnerId = pool[Math.floor(Math.random() * pool.length)];

        // Award the card to the winner 
        const db = loadDB();
        const winnerUser = getUser(db, winnerId);
        winnerUser.cards.push({ ...prizeCard, obtainedAt: Date.now() });
        saveDB(db);

        const winEmbed = EmbedBuilder.from(embed)
          .setTitle(`🏆 Showcase Winner: ${prizeCard.idol} (${prizeCard.group})`)
          .setDescription(
            `**Winner:** <@${winnerId}> *(out of ${pool.length} entrant${pool.length === 1 ? '' : 's'})*\n` +
            `**Prize:** **${prizeCard.idol}** (\`${prizeCard.id}\`) has been added to their inventory!`
          )
          .setColor(0x2ecc71);

        await interaction.editReply({ embeds: [winEmbed], components: [buildRow(true)] }).catch(() => {});
        await interaction.followUp({
          content: `🎉 Congrats <@${winnerId}>! You won **${prizeCard.idol}** (\`${prizeCard.id}\`) from the Flash Showcase!`
        }).catch(() => {});
      });

      return;
    }
        if (interaction.commandName === 'role-panel') {
      await interaction.deferReply({ ephemeral: true });

    
      const ROLES = {
        // Embed 1: DMs & Pings
        dmsOpen: '1578501676640501914',
        dmsClosed: '1578501717371125861',
        pingsOkay: '1578501517298892941',
        noPings: '1578501576103043132',

        // Embed 2: Age
        age18Plus: '1578502223674212464',
        age13to17: '1578502145332748340',

        // Embed 3: Pronouns
        she: '1579046412400857109',
        he: '1579047973403361280',
        they: '1579048006660006009',
        any: '1579048118840725514',
        ask: '1579048102248185876',
        other: '1579048151367553024',

        // Embed 4: Inventory & Trading
        invOpen: '1578502976434208868',
        invClosed: '1578502969169678640',
        trading: '1578501819964063974',
        notTrading: '1578501993683746957',

        // Embed 5: Server & Bot Pings
        cardDrop: '1579048832166268938',
        announcements: '1579048871181426749',
        botStatus: '1579048895428694056',
        newRegs: '1579048987623690280',
        newEvent: '1579049041474625536',
        partnership: '1580272250873970688',
        sneakPeek: '1579049078296154262',

        // Embed 6: Games and Giveaways
        games: '1583315347014946906',
        giveaways: '1583315003111641249',
        showcase: '1583314846198407199',

        // Embed 7: Early Supporter (Limited Time)
        earlySupporter: '1578253474867580959'
      };

      // --- EMBED 1: DMs & Pings
      const dmEmbed = new EmbedBuilder()
        .setTitle('💬 DM & Ping Preferences')
        .setDescription('Let other members know whether your DMs and pings are open!')
        .setColor(0x111184);

      const dmRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`role_${ROLES.dmsOpen}`).setLabel('DMs Open').setEmoji('📬').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`role_${ROLES.dmsClosed}`).setLabel('DMs Closed').setEmoji('📪').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`role_${ROLES.pingsOkay}`).setLabel('Pings Okay').setEmoji('🔔').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`role_${ROLES.noPings}`).setLabel('No Pings').setEmoji('🔕').setStyle(ButtonStyle.Secondary)
      );

      // --- EMBED 2: Age Range 
      const ageEmbed = new EmbedBuilder()
        .setTitle('🎂 Age Roles')
        .setDescription('Select your age bracket below.')
        .setColor(0x111184);

      const ageRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`role_${ROLES.age18Plus}`).setLabel('18+').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`role_${ROLES.age13to17}`).setLabel('13-17').setStyle(ButtonStyle.Primary)
      );

      // --- EMBED 3: Pronouns 
      const pronounEmbed = new EmbedBuilder()
        .setTitle('✨ Pronouns')
        .setDescription('Pick as many pronoun roles as you use!')
        .setColor(0x111184);

      const pronounRow1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`role_${ROLES.she}`).setLabel('She').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`role_${ROLES.he}`).setLabel('He').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`role_${ROLES.they}`).setLabel('They').setStyle(ButtonStyle.Secondary),
      );

      const pronounRow2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`role_${ROLES.any}`).setLabel('Any').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`role_${ROLES.ask}`).setLabel('Ask').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`role_${ROLES.other}`).setLabel('Other').setStyle(ButtonStyle.Secondary)
      );

      // --- EMBED 4: Inventory & Trading Status 
      const tradeEmbed = new EmbedBuilder()
        .setTitle('🎴 Inventory & Trading Status')
        .setDescription('Let collectors know if your binder is open for offers and trades!')
        .setColor(0x111184);

      const tradeRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`role_${ROLES.invOpen}`).setLabel('Inventory Open').setEmoji('📖').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`role_${ROLES.invClosed}`).setLabel('Inventory Closed').setEmoji('📕').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`role_${ROLES.trading}`).setLabel('Trading').setEmoji('🔄').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`role_${ROLES.notTrading}`).setLabel('Not Trading').setEmoji('⛔').setStyle(ButtonStyle.Secondary)
      );

      // --- EMBED 5: Notification Pings 
      const pingEmbed = new EmbedBuilder()
        .setTitle('📣 Notification Pings')
        .setDescription('Choose which updates and alerts you want to be pinged for!')
        .setColor(0x111184);

      const pingRow1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`role_${ROLES.cardDrop}`).setLabel('Card Drop Ping').setEmoji('🎴').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`role_${ROLES.announcements}`).setLabel('Announcements').setEmoji('📢').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`role_${ROLES.botStatus}`).setLabel('Bot Status Ping').setEmoji('🤖').setStyle(ButtonStyle.Primary)
      );

      const pingRow2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`role_${ROLES.newRegs}`).setLabel('New Regs').setEmoji('🆕').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`role_${ROLES.newEvent}`).setLabel('New Event').setEmoji('🎉').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`role_${ROLES.sneakPeek}`).setLabel('Sneak Peek').setEmoji('<:wolfchanpeek:1588269223711473784>').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`role_${ROLES.partnership}`).setLabel('Partnerships').setEmoji('🤝').setStyle(ButtonStyle.Primary)
      );

      // --- EMBED 6: Games and Giveaways
      const gamesEmbed = new EmbedBuilder()
        .setTitle('🎮 Games/Giveaway Ping')
        .setDescription('Choose which events you wanted to be pinged for!')
        .setColor(0x111184);

      const gamesRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`role_${ROLES.games}`).setLabel('Games').setEmoji('<:game:1588279572003164293>').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`role_${ROLES.giveaways}`).setLabel('Giveaways').setEmoji('Giveaway:1588279495239147563>').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`role_${ROLES.showcase}`).setLabel('Showcase').setEmoji('<:showcase:1588279526759342254>').setStyle(ButtonStyle.Primary)
      )

      // --- EMBED 7: Early Supporter (Limited Time) ---
      const earlyEmbed = new EmbedBuilder()
        .setTitle('🌟 Limited-Time Early Supporter Role')
        .setDescription(
          'Thank you for joining **Chris\' Studio** early!\n' +
          'Click the button below while it is still active to claim your exclusive **Early Supporter** role.'
        )
        .setColor(0x111184);

      const earlyRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`earlyrole_${ROLES.earlySupporter}`)
          .setLabel('Claim Early Supporter')
          .setEmoji('<:tasy:1580493278007267459>')
          .setStyle(ButtonStyle.Success)
      );

      // embeds in order
      await interaction.channel.send({ embeds: [dmEmbed], components: [dmRow] });
      await interaction.channel.send({ embeds: [ageEmbed], components: [ageRow] });
      await interaction.channel.send({ embeds: [pronounEmbed], components: [pronounRow1, pronounRow2] });
      await interaction.channel.send({ embeds: [tradeEmbed], components: [tradeRow] });
      await interaction.channel.send({ embeds: [pingEmbed], components: [pingRow1, pingRow2] });
      await interaction.channel.send({ embeds: [gamesEmbed], components: [gamesRow] });
      await interaction.channel.send({ embeds: [earlyEmbed], components: [earlyRow] });

      return interaction.editReply('✅ Posted all 7 role embeds!');
    }
   if (interaction.commandName === 'fix-card') {
      await interaction.deferReply({ ephemeral: true });

      if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.editReply('🚫 Only server staff can use this command.');
      }

      const oldId = interaction.options.getString('id').trim();
      const newId = interaction.options.getString('new_id')?.trim() || null;
      const attachment = interaction.options.getAttachment('image');
      const newIdol = interaction.options.getString('idol')?.trim() || null;
      const newGroup = interaction.options.getString('group')?.trim() || null;
      const newEra = interaction.options.getString('era')?.trim() || null;
      const newRarity = interaction.options.getString('rarity') || null;
     
      if (!newId && !attachment && !newIdol && !newGroup && !newEra && !newRarity) {
        return interaction.editReply(
          '❌ Please provide at least one field to fix (`new_id`, `image`, `idol`, `group`, `era`, or `rarity`).'
        );
      }

      const cardIndex = customCards.findIndex(c => c.id.toLowerCase() === oldId.toLowerCase());
      if (cardIndex === -1) {
        return interaction.editReply(
          `❌ Card ID \`${oldId}\` was not found in uploaded cards (if it was already cleaned up on restart, use \`/upload-card\` instead).`
        );
      }

      const previousExactId = customCards[cardIndex].id;

      // Prevents duplicate ids
      if (newId && newId.toLowerCase() !== previousExactId.toLowerCase()) {
        if (cards.some(c => c.id.toLowerCase() === newId.toLowerCase())) {
          return interaction.editReply(`❌ Card ID \`${newId}\` already exists on another card!`);
        }
      }

      const changes = [];
      const weightMap = { REC: 45, DRAFT: 35, DEMO: 20, PLATINUM: 10, BIRTHDAY_LIVESTREAM: 10, EXECUTIVE_SPECIAL: 10, BONUS_TRACK: 10, VIP_PRESS: 1 };

      // 1. Update Card ID
      if (newId) {
        customCards[cardIndex].id = newId;
        changes.push(`**Card ID:** \`${previousExactId}\` → \`${newId}\``);
      }

      // 2. Update image 
      if (attachment) {
        if (!attachment.contentType?.startsWith('image/')) {
          return interaction.editReply('❌ Please attach a valid image file (`.png`, `.jpg`, or `.webp`).');
        }

        const imgRes = await fetch(attachment.url);
        if (!imgRes.ok) {
          return interaction.editReply('❌ Could not download that attached image from Discord—please try again.');
        }
        const rawBuffer = Buffer.from(await imgRes.arrayBuffer());

        const webpBuffer = await sharp(rawBuffer)
          .resize(806, 1095, { fit: 'fill' })
          .webp({ quality: 85 })
          .toBuffer();

        customCards[cardIndex].image = `data:image/webp;base64,${webpBuffer.toString('base64')}`;
        changes.push('**Image:** Updated');
      }

      // 3. Update Idol, Group, Era, and/or Rarity + Weight
      if (newIdol) {
        customCards[cardIndex].idol = newIdol;
        changes.push(`**Idol:** ${newIdol}`);
      }
      if (newGroup) {
        customCards[cardIndex].group = newGroup;
        changes.push(`**Group:** ${newGroup}`);
      }
      if (newEra) {
        customCards[cardIndex].era = newEra;
        changes.push(`**Era:** ${newEra}`);
      }
      if (newRarity) {
        customCards[cardIndex].rarity = newRarity;
        customCards[cardIndex].weight = weightMap[newRarity] || 25;
        changes.push(`**Rarity:** ${newRarity} *(Weight: ${customCards[cardIndex].weight})*`);
      }

      // 4. Save updated and refresh live card pool
      cards = [...staticCards, ...customCards];
      
      if (newId && previousExactId.toLowerCase() !== finalExactId.toLowerCase()) {
        await BotData.deleteOne({ key: `card_${previousExactId}` });
      }

      await BotData.findOneAndUpdate(
        { key: `card_${finalExactId}` },
        { data: customCards[cardIndex] },
        { upsert: true }
      );

      // 5. Sync all changes
      const db = loadDB();
      let updatedCopies = 0;
      const finalExactId = customCards[cardIndex].id;

      for (const userId of Object.keys(db)) {
        const profile = db[userId];
        if (!profile) continue;

        if (Array.isArray(profile.cards)) {
          for (const ownedCard of profile.cards) {
            if (ownedCard && ownedCard.id.toLowerCase() === previousExactId.toLowerCase()) {
              if (newId) ownedCard.id = finalExactId;
              if (attachment) ownedCard.image = customCards[cardIndex].image;
              if (newIdol) ownedCard.idol = customCards[cardIndex].idol;
              if (newGroup) ownedCard.group = customCards[cardIndex].group;
              if (newEra) ownedCard.era = customCards[cardIndex].era;
              if (newRarity) {
                ownedCard.rarity = customCards[cardIndex].rarity;
                ownedCard.weight = customCards[cardIndex].weight;
              }
              updatedCopies++;
            }
          }
        }

        // Also update favoriteCard 
        if (newId && typeof profile.favoriteCard === 'string' && profile.favoriteCard.toLowerCase() === previousExactId.toLowerCase()) {
          profile.favoriteCard = finalExactId;
        }
      }

      if (updatedCopies > 0 || newId) {
        saveDB(db);
      }

      // 6. Clear image caches 
      for (const cacheId of [previousExactId, finalExactId]) {
        invThumbCache.delete(cacheId);
        bwThumbCache.delete(cacheId);
        resizedCardCache.delete(cacheId);
      }

      const previewEmbed = new EmbedBuilder()
        .setTitle(`🔧 Card Fixed: ${customCards[cardIndex].idol} (${customCards[cardIndex].group})`)
        .setDescription(
          `**Card ID:** \`${finalExactId}\`\n` +
          `${changes.join('\n')}\n` +
          `**Player Copies Updated:** ${updatedCopies}`
        )
        .setColor(0x111184);

      if (attachment) {
        previewEmbed.setThumbnail(attachment.url);
      }

      return interaction.editReply({ embeds: [previewEmbed] });
    }

    // /TOGGLE-EARLY (Admin command)
    if (interaction.commandName === 'toggle-early') {
      earlySupporterOpen = !earlySupporterOpen;
      await BotData.findOneAndUpdate(
        { key: 'early_supporter_open' },
        { data: earlySupporterOpen },
        { upsert: true }
      );

      return interaction.reply({
        content: earlySupporterOpen
          ? '🟢 **Early Supporter** role claiming is now **OPEN**!'
          : '🔴 **Early Supporter** role claiming has been **DEACTIVATED**! Anyone clicking the button will now see a closed message.',
        ephemeral: true
      });
    }
  } //  (interaction.isChatInputCommand()) Close
// Handle buttons
if (interaction.isButton()) {
  if (
      interaction.customId.startsWith('spawn5_') ||
      interaction.customId.startsWith('showcase_join_') ||
      interaction.customId.startsWith('mg_')
    ) {
      return;
    }
  // Handle standard role buttons
    if (interaction.customId.startsWith('role_')) {
      const roleId = interaction.customId.split('_')[1];
      const role = interaction.guild.roles.cache.get(roleId);

      if (!role) {
        return interaction.reply({ content: '❌ That role could not be found—check that the Role ID was pasted properly.', ephemeral: true });
      }

      const member = interaction.member;
      const hasRole = member.roles.cache.has(roleId);

      try {
        if (hasRole) {
          await member.roles.remove(roleId);
          return interaction.reply({ content: `➖ Removed the **${role.name}** role!`, ephemeral: true });
        } else {
          await member.roles.add(roleId);
          return interaction.reply({ content: `➕ Added the **${role.name}** role!`, ephemeral: true });
        }
      } catch (err) {
        console.error('Role toggle error:', err);
        return interaction.reply({
          content: '⚠️ I could not update that role—make sure my bot role is dragged **above** it in Server Settings -> Roles!',
          ephemeral: true
        });
      }
    }

    // Handle Early Supporter button
    if (interaction.customId.startsWith('earlyrole_')) {
      if (!earlySupporterOpen) {
        return interaction.reply({
          content: '🔒 The limited-time **Early Supporter** role is no longer available to claim!',
          ephemeral: true
        });
      }

      const roleId = interaction.customId.split('_')[1];
      const role = interaction.guild.roles.cache.get(roleId);

      if (!role) {
        return interaction.reply({ content: '❌ Early Supporter role not found—check the Role ID.', ephemeral: true });
      }

      const member = interaction.member;
      if (member.roles.cache.has(roleId)) {
        return interaction.reply({ content: `🌟 You already have the **${role.name}** role!`, ephemeral: true });
      }

      try {
        await member.roles.add(roleId);
        return interaction.reply({
          content: `🌟 Thank you for being here early! You claimed the **${role.name}** role!`,
          ephemeral: true
        });
      } catch (err) {
        console.error('Early Supporter role error:', err);
        return interaction.reply({
          content: '⚠️ Make sure my bot role is dragged **above** the Early Supporter role in Server Settings -> Roles!',
          ephemeral: true
        });
      }
    }
  // 1. Handle drop claim buttons
if (interaction.customId.startsWith('dropclaim_')) {
   const [, dropId, slotStr] = interaction.customId.split('_');
   const slot = parseInt(slotStr, 10);
   const dropData = activeDrops.get(dropId);

   if (!dropData) {
     return interaction.reply({ content: '⌛ This drop has already expired!', ephemeral: true });
   }

   const elapsed = Date.now() - dropData.createdAt;

   if (elapsed > 2 * 60 * 1000) {
     activeDrops.delete(dropId);
     return interaction.reply({ content: '⌛ Time is up! This drop has expired.', ephemeral: true });
   }

   if (elapsed < 5000 && interaction.user.id !== dropData.dropperId) {
     const waitSec = Math.ceil((5000 - elapsed) / 1000);
     return interaction.reply({
       content: `⏳ Only <@${dropData.dropperId}> can claim during the first 5 seconds! Wait **${waitSec}s**.`,
       ephemeral: true
     });
   }

   const db = loadDB();
   const user = getUser(db, interaction.user.id);
   const now = Date.now();

   const claimTimeLeft = COOLDOWNS.claim - (now - (user.cooldowns.claim || 0));
   if (claimTimeLeft > 0) {
     return interaction.reply({
       content: `⏳ Your claim is on cooldown! You can claim again **${formatDiscordCountdown(claimTimeLeft)}** before claiming another card.`,
       ephemeral: true
     });
   }

   if (dropData.claimedBy[slot]) {
     return interaction.reply({ content: `❌ Card **#${slot + 1}** was already claimed!`, ephemeral: true });
   }

   if (dropData.claimedBy.includes(interaction.user.id)) {
     return interaction.reply({ content: '⚠️ You already claimed a card from this drop!', ephemeral: true });
   }

   // Award the card and save cooldown
   const claimedCard = dropData.cards[slot];
   dropData.claimedBy[slot] = interaction.user.id;
   user.cards.push(claimedCard);
   user.cooldowns.claim = now;
   user.reminders.notified.claim = false;
   user.reminders.channelId = interaction.channelId;
   saveDB(db);

   const allClaimed = dropData.claimedBy.every(userId => userId !== null);
   if (allClaimed) activeDrops.delete(dropId);

   const updatedRow = new ActionRowBuilder().addComponents(
     dropData.cards.map((_, i) =>
       new ButtonBuilder()
         .setCustomId(`dropclaim_${dropId}_${i}`)
         .setLabel(dropData.claimedBy[i] ? `${i + 1} ✓` : `${i + 1}`)
         .setStyle(dropData.claimedBy[i] ? ButtonStyle.Secondary : ButtonStyle.Primary)
         .setDisabled(dropData.claimedBy[i] !== null)
     )
   );

   await interaction.update({ components: [updatedRow] });

   // Dismissible confirmation message
   await interaction.followUp({
     content: `You have claimed "${claimedCard.idol}"`,
     ephemeral: true
   });

   // summary embed right away
   if (allClaimed) {
     const claimedLines = dropData.cards.map((card, i) =>
       `**Card #${i + 1}: ${card.idol}** (<@${dropData.claimedBy[i]}>)\n**Era:** ${card.era}\n'${card.rarity}'`
     );

     const summaryEmbed = new EmbedBuilder()
       .setTitle('✨ Drop Complete — Claim Summary')
       .setDescription(claimedLines.join('\n\n'))
       .setColor(0x111184);

     await interaction.channel.send({ embeds: [summaryEmbed] }).catch(() => {});
   }
   return;
 }
    if (interaction.customId.startsWith('colpage_')) {
      const [, ownerId, targetPageStr] = interaction.customId.split('_');

      if (interaction.user.id !== ownerId) {
        return interaction.reply({ content: 'Run `/collection` yourself to browse your own collection!', ephemeral: true });
      }

      const colSession = activeCollections.get(ownerId);
      if (!colSession) {
        return interaction.reply({ content: '⌛ This collection session expired—run `/collection` again!', ephemeral: true });
      }

      await interaction.deferUpdate();
      const targetPage = parseInt(targetPageStr, 10);
      const updatedPayload = await buildCollectionPage(
        colSession.username,
        ownerId,
        colSession.items,
        colSession.ownedCount,
        targetPage
      );
      return interaction.editReply(updatedPayload);
    }
// Missing View!
  if (interaction.customId.startsWith('missview_')) {
      const [, ownerId, targetIndexStr] = interaction.customId.split('_');

      if (interaction.user.id !== ownerId) {
        return interaction.reply({ content: 'Run `/view missing` yourself to browse your missing cards!', ephemeral: true });
      }

      const missingList = activeMissingViews.get(ownerId);
      if (!missingList) {
        return interaction.reply({ content: '⌛ This session expired—run `/view missing` again!', ephemeral: true });
      }

      await interaction.deferUpdate();
      const targetIndex = parseInt(targetIndexStr, 10);
      const updatedPayload = await buildMissingViewPage(ownerId, missingList, targetIndex);
      return interaction.editReply(updatedPayload);
    }

  // Handle Trade buttons
  if (interaction.customId.startsWith('trade_')) {
    const parts = interaction.customId.split('_');
    const action = parts[1];
    const senderId = parts[2];
    const receiverId = parts[3];

      if (interaction.user.id !== receiverId) {
        return interaction.reply({ content: 'Only the person receiving this trade offer can click these buttons!', ephemeral: true });
      }

      const disabledRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('trade_done')
          .setLabel(action === 'accept' ? 'Trade Completed' : 'Trade Declined')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(true)
      );

      if (action === 'decline') {
        return interaction.update({ content: '❌ Trade was declined.', components: [disabledRow] });
      }

      const db = loadDB();
      const senderIndex = parseInt(parts[4], 10);
      const receiverIndex = parseInt(parts[5], 10);
      const sender = getUser(db, senderId);
      const receiver = getUser(db, receiverId);

      if (!sender.cards[senderIndex] || !receiver.cards[receiverIndex]) {
        return interaction.update({ content: '⚠️ Trade failed because one of the cards moved slots.', components: [disabledRow] });
      }

      const temp = sender.cards[senderIndex];
      sender.cards[senderIndex] = receiver.cards[receiverIndex];
      receiver.cards[receiverIndex] = temp;
      saveDB(db);

      return interaction.update({ content: '✅ **Trade successful!** Both binders have been updated.', components: [disabledRow] });
    }

    // Handle Inventory Page buttons
      if (interaction.customId.startsWith('invpage_')) {
      const [, ownerId, targetPageStr] = interaction.customId.split('_');
       if (interaction.user.id !== ownerId) {
        return interaction.reply({ content: 'Run `/inventory` yourself to browse your own binder!', ephemeral: true });
      }

      const invSession = activeInventories.get(ownerId);
      if (!invSession || !Array.isArray(invSession.cards) || invSession.cards.length === 0) {
        return interaction.reply({ content: '⌛ This inventory session expired—run `/inventory` again!', ephemeral: true });
      }

  
      await interaction.deferUpdate();
      const targetPage = parseInt(targetPageStr, 10) || 0;
      const updatedPayload = await buildInventoryPage(
        invSession.username, 
        ownerId, 
        invSession.cards, 
        invSession.totalOwnedCount ?? invSession.cards.length,
        targetPage
      );
      return interaction.editReply(updatedPayload);
      }
    } // (if (interaction.isButton()) close
  } catch (err) { // Closes try { 
     if (err.code === 10062 || err.code === 40060) {
       console.warn(`⚠️ Ignored expired/acknowledged interaction (${err.code}):`, err.message);
       return;
     }
    console.error('Interaction error:', err);
    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: `⚠️ Error: \`${err.message}\``, ephemeral: true }).catch(() => {});
    } else if (interaction.deferred && !interaction.replied) {
      await interaction.editReply(`⚠️ Error: \`${err.message}\``).catch(() => {});
    }
  } // Closes catch (err)
}); // Closes client.on('interactionCreate')
// Error & Keep-Alive Listeners (OUTSIDE interactionCreate)
client.on('error', (error) => {
  console.error('Discord client error:', error);
});

process.on('unhandledRejection', (error) => {
  console.error('Unhandled promise rejection:', error);
});

const express = require('express');
const app = express();
app.get('/', (_req, res) => {
  res.status(200).send(client.isReady() ? 'Chris Bot is awake!' : 'Chris Bot is starting up...');
});

let disconnectTimer = null;

client.on('shardDisconnect', () => {
  console.warn('⚠️ Discord Gateway disconnected! Starting 30s reconnect watchdog...');
  if (!disconnectTimer) {
    disconnectTimer = setTimeout(() => {
      console.error('❌ Still disconnected after 30s — restarting process...');
      process.exit(1);
    }, 30000);
  }
});

client.on('shardResume', () => {
  console.log('✅ Discord Gateway reconnected!');
  if (disconnectTimer) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }
});
app.listen(process.env.PORT || 3000, () => console.log('Keep-alive server ready'));

async function startBot() {
  try {
    await mongoose.connect(process.env.MONGO_URI);
    console.log('✅ Connected to MongoDB Atlas!');

    // Load all players' inventories, Tracks, profiles, and reminders
    const savedDoc = await BotData.findOne({ key: 'main_db' });
    if (savedDoc && savedDoc.data && Object.keys(savedDoc.data).length > 0) {
      dbCache = savedDoc.data;
      console.log('📦 Loaded saved player data from MongoDB!');
    }
    dbLoaded = true; // Unlock saveDB() ONLY after player data is loaded!

    // Load Early Supporter button state
    const earlyDoc = await BotData.findOne({ key: 'early_supporter_open' });
    if (earlyDoc && typeof earlyDoc.data === 'boolean') {
      earlySupporterOpen = earlyDoc.data;
    }

    // Load and verify custom uploaded cards
    const customCardsDoc = await BotData.findOne({ key: 'custom_cards' });
    const individualCardDocs = await BotData.find({ key: /^card_/ });

    const combinedRawCards = [
      ...(customCardsDoc && Array.isArray(customCardsDoc.data) ? customCardsDoc.data : []),
      ...individualCardDocs.map(doc => doc.data).filter(Boolean)
      ];
    
      const validCustomCards = [];
      let removedLegacyCount = 0;

      for (const c of combinedRawCards) {
        if (
          c &&
          typeof c.id === 'string' &&
          typeof c.image === 'string' &&
          (c.image.startsWith('data:image/') || c.image.startsWith('./') || c.image.startsWith('images/'))
        ) {
        if (!validCustomCards.some(existing => existing.id === c.id)) {
          validCustomCards.push(c);
          }
        } else {
          console.warn(`⚠️ Removing broken uploaded card "${c?.id}" (${c?.idol})`);
          removedLegacyCount++;
        }
      }
      customCards = validCustomCards;
      cards = [...staticCards, ...customCards];
      console.log(`🃏 Loaded ${customCards.length} uploaded cards from MongoDB!`);

      if (removedLegacyCount > 0 && customCardsDoc && Array.isArray(customCardsDoc.data)) {
        const cleanedLegacy = customCardsDoc.data.filter(
          c =>
            c &&
            typeof c.id === 'string' &&
            typeof c.image === 'string' &&
            (c.image.startsWith('data:image/') || c.image.startsWith('./') || c.image.startsWith('images/'))
        );
        await BotData.findOneAndUpdate(
          { key: 'custom_cards' },
          { data: cleanedLegacy },
          { upsert: true }
        ).catch(err => console.warn('⚠️ Skipped rewriting legacy custom_cards:', err.message));
        console.log(`🧹 Cleaned ${removedLegacyCount} broken card(s) from custom_cards.`);
      }
    client.on('error', err => console.error('❌ Discord Client Error:', err));
    client.on('warn', info => console.warn('⚠️ Discord Client Warning:', info));
       client.on('debug', msg => {
      if (msg.includes('429') || msg.includes('Gateway') || msg.includes('Identifying') || msg.includes('Ready')) {
        console.log('🔍 Discord Debug:', msg);
      }
    });
  console.log('🔑 Connecting to Discord Gateway...');
    const loginTimeout = setTimeout(() => {
      console.error('❌ Discord login timed out after 3m (likely Render shared IP rate limit) — restarting...');
      process.exit(1);
    }, 180000);
    try {
      const gwRes = await fetch('https://discord.com', {
        headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN}` }
      });
      console.log('🌐 Discord Gateway Status:', gwRes.status, 'Retry-After:', gwRes.headers.get('retry-after'));
      if (gwRes.status === 429) {
        console.error('🚫 RATE LIMITED IP! Blocked for', gwRes.headers.get('retry-after'), 'seconds.');
      }
    } catch (fetchErr) {
      console.error('🌐 Gateway fetch error:', fetchErr.message);
    }


    await client.login(process.env.DISCORD_TOKEN);
    clearTimeout(loginTimeout);
  } catch (err) {
    console.error('❌ Failed to start bot:', err);
  }
}

startBot();
