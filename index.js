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
      const buf = await sharp(card.image)
        .resize(cardWidth, cardHeight, { fit: 'fill' })
        .png()
        .toBuffer();
      resizedCardCache.set(card.id, buf);
      return buf;
    })
  );

  // 2. Stitch all 3 cards side-by-side and encode as fast, lightweight WebP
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
const cards = require('./cards');

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const activeDrops = new Map();
const activeInventories = new Map(); // Stores open /inventory pages in memory
const invThumbCache = new Map(); // Caches small binder thumbnails in RAM for fast page flips 
const CARDS_PER_PAGE = 10;

// Builds the embed and Prev/Next buttons for a specific inventory page
async function buildInventoryPage(username, ownerId, filteredCards, page) {
  const totalPages = Math.ceil(filteredCards.length / CARDS_PER_PAGE);
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * CARDS_PER_PAGE;
  const pageItems = filteredCards.slice(start, start + CARDS_PER_PAGE);
  
  const cols = 5;
  const rows = Math.ceil(pageItems.length / cols);
  const thumbW = 180;
  const thumbH = 245; // Matches your 806 x 1095 aspect ratio
  const gap = 10;

  const gridWidth = cols * thumbW + (cols - 1) * gap;
  const gridHeight = rows * thumbH + (rows - 1) * gap;

  const thumbBuffers = await Promise.all(
    pageItems.map(async ({ card }) => {
      if (invThumbCache.has(card.id)) return invThumbCache.get(card.id);
      const buf = await sharp(card.image)
        .resize(thumbW, thumbH, { fit: 'fill' })
        .webp({ quality: 75, effort: 1 })
        .toBuffer();
      invThumbCache.set(card.id, buf);
      return buf;
    })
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
    .webp({ quality: 80, effort: 2 })
    .toBuffer();

  const attachment = new AttachmentBuilder(gridBuffer, { name: 'binder.webp' });

  // 2. Build the matching slot list below the binder image
  const list = pageItems
    .map(({ card, slot }) => {
      const tag = card.event ? ` 🎉 *(${card.event})*` : card.birthday ? ` 🎂 *(Birthday)*` : '';
      return `**#${slot}** — ${card.idol} (${card.group}) • *${card.era}* **[${card.rarity}]**${tag}`;
    })
    .join('\n');

  const embed = new EmbedBuilder()
    .setTitle(`📒 ${username}'s Binder (${filteredCards.length} total)`)
    .setDescription(list)
    .setImage('attachment://binder.webp')
    .setColor(0x9b59b6)
    .setFooter({ text: `Page ${safePage + 1} of ${totalPages} • Use /view owned slot:# to inspect at full 806x1095!` });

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
let activeEvent = {
  active: false,
  name: 'None'
};

// Shop Prices in Tracks (adjust numbers anytime!)
const SHOP_PRICES = {
  rarity_1: 200,      // Random 1★ card
  rarity_2: 350,      // Random 2★ card
  rarity_3: 750,      // Random 3★ card
  rarity_4: 1500,     // Random 4★ card
  event_card: 5000,   // Random card from active event
  boost_group: 500,   // 3x drop rate for a chosen group (lasts 5 drops)
  boost_idol: 600,    // 4x drop rate for a chosen idol (lasts 5 drops)
  boost_event: 1000,  // 2x drop rate for an active event (lasts 5 drops)
  box_random5: 600,   // Box: 5 random cards
  box_group5: 900,    // Box: 5 cards from a chosen group
  box_idol5: 1100,    // Box: 5 cards of a chosen idol
  box_bday3: 800,     // Box: 3 birthday cards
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
  boost_group: '8 Makes 1', // 3x drop rate for a chosen group (lasts 5 drops)
  boost_idol: "CB97's Choice", // 4x drop rate for a chosen idol (lasts 5 drops)
  boost_event: "WolfChan's Magic Touch" // 2x drop rate for an active event (lasts 5 drops)
};
const BOOST_DURATION = 5; // Number of drops a boost lasts
// Upgrade getUser to track active power-up boosts
function getUser(db, userId) {
  if (!db[userId] || Array.isArray(db[userId])) {
    db[userId] = { balance: 0, cards: [], cooldowns: {}, boost: null };
  }
  if (!db[userId].cooldowns) db[userId].cooldowns = {};
  if (typeof db[userId].balance !== 'number') db[userId].balance = 0;
  if (db[userId].boost === undefined) db[userId].boost = null;
   db[userId].cards = db[userId].cards.map(savedCard => {
    if (!savedCard) return savedCard;
    const latest = cards.find(c => c.id === savedCard.id);
    return latest ? { ...savedCard, ...latest } : savedCard;
  });
  return db[userId];
}

// Upgraded weighted card picker that respects Group/Idol power-ups
function getRandomCard(user = null, pool = cards) {
  if (!pool || pool.length === 0) return null;

  const weightedPool = pool.map(card => {
    let w = card.weight || 10;
    if (user && user.boost && user.boost.remaining > 0) {
      if (user.boost.type === 'group' && card.group.toLowerCase() === user.boost.target.toLowerCase()) {
        w *= 3; // 3x weight boost for chosen group
      }
      if (user.boost.type === 'idol' && card.idol.toLowerCase() === user.boost.target.toLowerCase()) {
        w *= 4; // 4x weight boost for chosen idol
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
// Helper functions to load and save user inventories
const mongoose = require('mongoose');

// MongoDB Schema to store all player profiles
const botDataSchema = new mongoose.Schema({
  key: { type: String, unique: true },
  data: { type: mongoose.Schema.Types.Mixed, default: {} }
});
const BotData = mongoose.model('BotData', botDataSchema);

let dbCache = {}; // Fast in-memory copy synced to MongoDB

function loadDB() {
  return dbCache;
}

function saveDB(data) {
  dbCache = data;
  BotData.findOneAndUpdate(
    { key: 'main_db' },
    { data: dbCache },
    { upsert: true }
  ).catch(err => console.error('MongoDB save error:', err));
}
const CURRENCY_NAME = 'Tracks';

const COOLDOWNS = {
  drop: 10 * 60 * 1000,  // 10 Minutes
  claim: 1 * 60 * 1000,           // 1 minute
  daily: 24 * 60 * 60 * 1000,       // 24 hours
  weekly: 7 * 24 * 60 * 60 * 1000,  // 7 days
  monthly: 30 * 24 * 60 * 60 * 1000 // 30 days
};

const REWARDS = {
  daily: 1000,
  weekly: 5000,
  monthly: 15000
};

// Automatically upgrades old user entries so existing cards stay safe
function getUser(db, userId) {
  if (!db[userId]) {
    db[userId] = { balance: 0, cards: [], cooldowns: {} };
  } else if (Array.isArray(db[userId])) {
    db[userId] = { balance: 0, cards: db[userId], cooldowns: {} };
  }
  if (!db[userId].cooldowns) db[userId].cooldowns = {};
  if (typeof db[userId].balance !== 'number') db[userId].balance = 0;
  return db[userId];
}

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
// Pick a random card using rarity weights
function getRandomCard() {
  const totalWeight = cards.reduce((sum, card) => sum + card.weight, 0);
  let random = Math.random() * totalWeight;
  for (const card of cards) {
    if (random < card.weight) return card;
    random -= card.weight;
  }
  return cards[0];
}

// 1. Register your slash commands
const commands = [
  new SlashCommandBuilder()
    .setName('drop')
    .setDescription('Drop 3 random K-pop photocards claim 1 and other players can claim the others!'),
  //Inventory command with optional filters for group, idol, rarity, and event
    new SlashCommandBuilder()
    .setName('inventory')
    .setDescription('View all the photocards in your collection.')
    .addStringOption(opt => opt.setName('group').setDescription('Filter by group name'))
    .addStringOption(opt => opt.setName('idol').setDescription('Filter by idol name'))
    .addStringOption(opt => opt.setName('rarity').setDescription('Filter by rarity').addChoices(
        { name: '1★', value: '1★' },
        { name: '2★', value: '2★' },
        { name: '3★', value: '3★' },
        { name: '4★', value: '4★' }
      )
    )
    .addStringOption(opt => opt.setName('event').setDescription('Filter by event name (or type "any")')),
    // /shop
  new SlashCommandBuilder()
    .setName('shop')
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
          { name: `1★ Random Card (${SHOP_PRICES.rarity_1} Tracks)`, value: 'rarity_1' },
          { name: `2★ Random Card (${SHOP_PRICES.rarity_2} Tracks)`, value: 'rarity_2' },
          { name: `3★ Random Card (${SHOP_PRICES.rarity_3} Tracks)`, value: 'rarity_3' },
          { name: `4★ Random Card (${SHOP_PRICES.rarity_4} Tracks)`, value: 'rarity_4' },
          { name: `Active Event Card (${SHOP_PRICES.event_card} Tracks)`, value: 'event_card' },
          { name: `Group Drop Boost - 5 Drops (${SHOP_PRICES.boost_group} Tracks)`, value: 'boost_group' },
          { name: `Idol Drop Boost - 5 Drops (${SHOP_PRICES.boost_idol} Tracks)`, value: 'boost_idol' },
          { name: `Box: 5 Random Cards (${SHOP_PRICES.box_random5} Tracks)`, value: 'box_random5' },
          { name: `Box: 5 Group Cards (${SHOP_PRICES.box_group5} Tracks)`, value: 'box_group5' },
          { name: `Box: 5 Idol Cards (${SHOP_PRICES.box_idol5} Tracks)`, value: 'box_idol5' },
          { name: `Box: 3 Birthday Cards (${SHOP_PRICES.box_bday3} Tracks)`, value: 'box_bday3' },
          { name: `Box: 2 Event Cards (${SHOP_PRICES.box_event2} Tracks)`, value: 'box_event2' }
        )
    )
    .addStringOption(opt =>
      opt
        .setName('target')
        .setDescription('Group or Idol name (required for Group/Idol boosts and Group/Idol boxes)')
        .setRequired(false)
    ),

  // /view (supports both owned cards and missing cards)
  new SlashCommandBuilder()
    .setName('view')
    .setDescription('Inspect any card in full 806x1095 size!')
    .addSubcommand(sub =>
      sub
        .setName('owned')
        .setDescription('View a card from your own /inventory')
        .addIntegerOption(opt => opt.setName('slot').setDescription('Slot number from your /inventory').setRequired(true))
    )
    .addSubcommand(sub =>
      sub
        .setName('missing')
        .setDescription('Browse or inspect a card you do NOT own yet')
        .addStringOption(opt => opt.setName('card_id').setDescription('Optional specific Card ID to preview (leave blank for random missing card)'))
    ),

  // STAFF: Toggle active event on or off
  new SlashCommandBuilder()
    .setName('set-event')
    .setDescription('[Staff] Turn a shop/drop event on or off.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addBooleanOption(opt => opt.setName('active').setDescription('True to turn event ON, False to turn OFF').setRequired(true))
    .addStringOption(opt => opt.setName('name').setDescription('Event name matching cards.js (e.g., Halloween 2026)')),
    //Bank command to check how many Tracks a user has
  new SlashCommandBuilder()
    .setName('bank')
    .setDescription(`Check how many ${CURRENCY_NAME} you have.`),
  new SlashCommandBuilder()
    .setName('daily')
    .setDescription(`Claim your daily ${CURRENCY_NAME} reward!`),
  new SlashCommandBuilder()
    .setName('weekly')
    .setDescription(`Claim your weekly ${CURRENCY_NAME} reward!`),
  new SlashCommandBuilder()
    .setName('monthly')
    .setDescription(`Claim your monthly ${CURRENCY_NAME} reward!`),
  new SlashCommandBuilder()
    .setName('cooldowns')
    .setDescription('Check your cooldown timers.'),
  new SlashCommandBuilder()
    .setName('trade')
    .setDescription('Trade one of your photocards with another player.')
    .addUserOption(opt =>
      opt.setName('user').setDescription('Who do you want to trade with?').setRequired(true)
    )
    .addIntegerOption(opt =>
      opt.setName('your_card').setDescription('Card number from your /inventory').setRequired(true)
    )
    .addIntegerOption(opt =>
      opt.setName('their_card').setDescription('Card number from their /inventory').setRequired(true)
    ),
    new SlashCommandBuilder()
    .setName('give-tracks')
    .setDescription('[Staff] Give Tracks to a player.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild) // Hides from normal members
    .addUserOption(opt =>
      opt.setName('user').setDescription('Player to reward').setRequired(true)
    )
    .addIntegerOption(opt =>
      opt.setName('amount').setDescription('Amount of Tracks to give').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('spawn-card')
    .setDescription('[Staff] Drop a specific photocard by ID.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(opt =>
      opt.setName('card_id').setDescription('Card ID from cards.js (e.g., karina-01)').setRequired(true)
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

  // STAFF: Add a card directly to a player's inventory by Card ID
  new SlashCommandBuilder()
    .setName('add-card')
    .setDescription("[Staff] Add a specific card directly to a player's inventory.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addUserOption(opt =>
      opt.setName('user').setDescription('Player receiving the card').setRequired(true)
    )
    .addStringOption(opt =>
      opt.setName('card_id').setDescription('Card ID from cards.js (e.g., bangchan-01)').setRequired(true)
    ),

  // STAFF: Remove a card from a player's inventory by slot number
  new SlashCommandBuilder()
    .setName('remove-card')
    .setDescription("[Staff] Remove a card from a player's inventory by slot number.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addUserOption(opt =>
      opt.setName('user').setDescription('Player whose card you want to remove').setRequired(true)
    )
    .addIntegerOption(opt =>
      opt.setName('slot').setDescription('Card slot number from their /inventory (e.g., 1)').setRequired(true)
    ),
].map(cmd => cmd.toJSON());

client.once('clientReady', async () => {
  console.log(`Logged in as ${client.user.tag}!`);
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
  console.log('Commands (/drop, /inventory) registered!');
});

// 2. Handle slash commands and button clicks
client.on('interactionCreate', async (interaction) => {
  if (interaction.isChatInputCommand()) {
       if (interaction.commandName === 'drop') {
      const db = loadDB();
      const user = getUser(db, interaction.user.id);
      const now = Date.now();
      const timeLeft = COOLDOWNS.drop - (now - (user.cooldowns.drop || 0));

      if (timeLeft > 0) {
        return interaction.reply({
          content: `⏳ You can drop again in **${formatTime(timeLeft)}**!`,
          ephemeral: true
        });
      }

      // Defer reply so Discord waits while the 3 images stitch together
      await interaction.deferReply();

      user.cooldowns.drop = now;
      saveDB(db);

      const droppedCards = [getRandomCard(), getRandomCard(), getRandomCard()];
      const dropId = `${interaction.id}`;
      console.time('Sharp Processing');
      const collageBuffer = await createDropCollage(droppedCards);
      console.timeEnd('Sharp Processing');
      const attachment = new AttachmentBuilder(collageBuffer, { name: 'drop.webp' });

      // List all 3 cards inside a single embed
      const description = droppedCards
        .map((card, i) => `**${i + 1}.** ${card.idol} (${card.group}) — *${card.era}* **[${card.rarity}]**`)
        .join('\n');

      const singleEmbed = new EmbedBuilder()
        .setTitle(`✨ ${(interaction.member?.displayName || interaction.user.displayName)}'s Song Drop`)
        .setDescription(description)
        .setImage('attachment://drop.webp')
        .setColor(0xff69b4)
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
  

      // Automatically expire unclaimed buttons after 2 minutes
      setTimeout(async () => {
        const dropData = activeDrops.get(dropId);
        if (!dropData) return;

        const expiredRow = new ActionRowBuilder().addComponents(
          dropData.cards.map((_, i) =>
            new ButtonBuilder()
              .setCustomId(`expired_${dropId}_${i}`)
              .setLabel(dropData.claimedBy[i] ? `${i + 1} (Claimed)` : `${i + 1} (Expired)`)
              .setStyle(ButtonStyle.Secondary)
              .setDisabled(true)
          )
        );

        activeDrops.delete(dropId);
        await replyMessage.edit({
          content: '⌛ This drop has expired!',
          components: [expiredRow]
        }).catch(() => {});
      }, 2 * 60 * 1000);

      return;
    }
    if (interaction.commandName === 'bank') {
      const db = loadDB();
      const user = getUser(db, interaction.user.id);

      const embed = new EmbedBuilder()
        .setTitle(`🎧 ${(interaction.member?.displayName || interaction.user.displayName)}'s Bank`)
        .setDescription(`You currently have **${user.balance} ${CURRENCY_NAME}**.`)
        .setColor(0x3498db);

      return interaction.reply({ embeds: [embed] });
    }

    // /DAILY, /WEEKLY, /MONTHLY
    if (['daily', 'weekly', 'monthly'].includes(interaction.commandName)) {
      const db = loadDB();
      const user = getUser(db, interaction.user.id);
      const type = interaction.commandName;
      const now = Date.now();
      const timeLeft = COOLDOWNS[type] - (now - (user.cooldowns[type] || 0));

      if (timeLeft > 0) {
        return interaction.reply({
          content: `⏳ You already claimed your **${type}** reward! Come back in **${formatTime(timeLeft)}**.`,
          ephemeral: true
        });
      }

      const amount = REWARDS[type];
      user.balance += amount;
      user.cooldowns[type] = now;
      saveDB(db);

      const embed = new EmbedBuilder()
        .setTitle(`${type.charAt(0).toUpperCase() + type.slice(1)} Reward Claimed!`)
        .setDescription(`You earned **+${amount} ${CURRENCY_NAME}**!\nBank Balance: **${user.balance} ${CURRENCY_NAME}**`)
        .setColor(0x2ecc71);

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

    // /ADD-CARD (Staff Only)
    if (interaction.commandName === 'add-card') {
      if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.reply({ content: '🚫 Only server staff can use this command.', ephemeral: true });
      }

      const targetUser = interaction.options.getUser('user');
      const cardId = interaction.options.getString('card_id');
      const card = cards.find(c => c.id === cardId);

      if (!card) {
        return interaction.reply({
          content: `❌ No card found with ID \`${cardId}\`. Double-check your \`cards.js\` file.`,
          ephemeral: true
        });
      }

      const db = loadDB();
      const targetProfile = getUser(db, targetUser.id);
      targetProfile.cards.push(card);
      saveDB(db);

      return interaction.reply({
        content: `✅ Added **${card.idol} (${card.group}) [${card.rarity}]** to **${targetUser.username}**'s inventory!`
      });
    }

    // /REMOVE-CARD (Staff Only)
    if (interaction.commandName === 'remove-card') {
      if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.reply({ content: '🚫 Only server staff can use this command.', ephemeral: true });
      }

      const targetUser = interaction.options.getUser('user');
      const slot = interaction.options.getInteger('slot');
      const index = slot - 1;

      const db = loadDB();
      const targetProfile = getUser(db, targetUser.id);

      if (index < 0 || index >= targetProfile.cards.length) {
        return interaction.reply({
          content: `❌ **${targetUser.username}** does not have a card at slot **#${slot}** (they have ${targetProfile.cards.length} cards).`,
          ephemeral: true
        });
      }

      const [removedCard] = targetProfile.cards.splice(index, 1);
      saveDB(db);

      return interaction.reply({
        content: `🗑️ Removed **#${slot} — ${removedCard.idol} (${removedCard.group}) [${removedCard.rarity}]** from **${targetUser.username}**'s inventory.`
      });
    }
    // /INVENTORY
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

      const filtered = user.cards
        .map((card, index) => ({ card, slot: index + 1 }))
        .filter(({ card }) => {
          if (groupFilter && !card.group.toLowerCase().includes(groupFilter)) return false;
          if (idolFilter && !card.idol.toLowerCase().includes(idolFilter)) return false;
          if (rarityFilter && card.rarity !== rarityFilter) return false;
          if (eventFilter) {
            if (!card.event) return false;
            if (eventFilter !== 'any' && !card.event.toLowerCase().includes(eventFilter)) return false;
          }
          return true;
        });

      if (filtered.length === 0) {
        return interaction.editReply('🔍 No cards in your binder matched those filters.');
      }

      activeInventories.set(interaction.user.id, {
        username: (interaction.member?.displayName || interaction.user.displayName),
        cards: filtered
      });

      const pagePayload = await buildInventoryPage((interaction.member?.displayName || interaction.user.displayName), interaction.user.id, filtered, 0);
      return interaction.editReply(pagePayload);
    }

    // /SHOP
    if (interaction.commandName === 'shop') {
      const eventStatus = activeEvent.active
        ? `🟢 **ACTIVE EVENT:** ${activeEvent.name}`
        : `🔴 **No Active Event** *(Event items locked until an event starts)*`;

      const embed = new EmbedBuilder()
        .setTitle(`🛒 ${CURRENCY_NAME} Shop`)
        .setDescription(
          `${eventStatus}\nUse \`/buy\` to purchase items!\n\n` +
          `**🎴 Single Rarity Cards**\n` +
          `• **REC Card:** ${SHOP_PRICES.rarity_1} ${CURRENCY_NAME}\n` +
          `• **DRAFT Card:** ${SHOP_PRICES.rarity_2} ${CURRENCY_NAME}\n` +
          `• **DEMO Card:** ${SHOP_PRICES.rarity_3} ${CURRENCY_NAME}\n` +
          `• **PLATINUM Card:** ${SHOP_PRICES.rarity_4} ${CURRENCY_NAME}\n` +
          `• **Event Card:** ${SHOP_PRICES.event_card} ${CURRENCY_NAME} *(Active event only)*\n\n` +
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
        .setColor(0x1abc9c);

      return interaction.reply({ embeds: [embed] });
    }

    // /BUY
    if (interaction.commandName === 'buy') {
      const db = loadDB();
      const user = getUser(db, interaction.user.id);
      const item = interaction.options.getString('item');
      const target = interaction.options.getString('target')?.trim();
      const price = SHOP_PRICES[item];

      // 1. Check active event requirement for event items
      if (['event_card', 'box_event2'].includes(item) && !activeEvent.active) {
        return interaction.reply({ content: '🚫 Event cards and Event boxes can only be bought while an event is active!', ephemeral: true });
      }

      // 2. Check target name requirement for Group/Idol items
      if (['boost_group', 'boost_idol', 'box_group5', 'box_idol5'].includes(item) && !target) {
        return interaction.reply({ content: '⚠️ Please enter a **group** or **idol** name in the `target` option!', ephemeral: true });
      }

      // 3. Check Tracks balance
      if (user.balance < price) {
        return interaction.reply({
          content: `❌ You need **${price} ${CURRENCY_NAME}**, but you only have **${user.balance} ${CURRENCY_NAME}**.`,
          ephemeral: true
        });
      }

      // Helper to pull N random cards from a filtered pool
      const pullMultiple = (pool, count) => {
        const won = [];
        for (let i = 0; i < count; i++) {
          const picked = getRandomCard(null, pool);
          if (picked) won.push(picked);
        }
        return won;
      };

      let rewardSummary = '';

      // --- HANDLE RARITY CARDS ---
      if (item.startsWith('rarity_')) {
        const tier = `${item.split('_')[1]}★`;
        const pool = cards.filter(c => c.rarity === tier);
        if (pool.length === 0) return interaction.reply({ content: `No **${tier}** cards exist in the pool yet!`, ephemeral: true });

        const wonCard = getRandomCard(null, pool);
        user.balance -= price;
        user.cards.push(wonCard);
        rewardSummary = `You pulled **${wonCard.idol} (${wonCard.group}) — ${wonCard.era} [${wonCard.rarity}]**!`;
      }

      // --- HANDLE EVENT CARD ---
      else if (item === 'event_card') {
        const pool = cards.filter(c => c.event && c.event.toLowerCase() === activeEvent.name.toLowerCase());
        if (pool.length === 0) return interaction.reply({ content: `No cards found for event **${activeEvent.name}**!`, ephemeral: true });

        const wonCard = getRandomCard(null, pool);
        user.balance -= price;
        user.cards.push(wonCard);
        rewardSummary = `🎉 Event Pull: **${wonCard.idol} (${wonCard.group}) — ${wonCard.era} [${wonCard.rarity}]**!`;
      }

      // --- HANDLE POWER-UPS ---
      else if (item === 'boost_group' || item === 'boost_idol') {
        const type = item === 'boost_group' ? 'group' : 'idol';
        const exists = cards.some(c => c[type].toLowerCase() === target.toLowerCase());
        if (!exists) return interaction.reply({ content: `❌ Couldn't find any cards matching ${type} **"${target}"**.`, ephemeral: true });

        user.balance -= price;
        user.boost = { type, target, remaining: 5 };
        rewardSummary = `⚡ Activated **${target}** (${type}) drop rate boost for your next **5 `/drop` commands**!`;
      }

      // --- HANDLE BOXES ---
      else if (item.startsWith('box_')) {
        let pulled = [];

        if (item === 'box_random5') {
          pulled = pullMultiple(cards, 5);
        } else if (item === 'box_group5') {
          const pool = cards.filter(c => c.group.toLowerCase() === target.toLowerCase());
          if (pool.length === 0) return interaction.reply({ content: `❌ No cards found for group **"${target}"**.`, ephemeral: true });
          pulled = pullMultiple(pool, 5);
        } else if (item === 'box_idol5') {
          const pool = cards.filter(c => c.idol.toLowerCase() === target.toLowerCase());
          if (pool.length === 0) return interaction.reply({ content: `❌ No cards found for idol **"${target}"**.`, ephemeral: true });
          pulled = pullMultiple(pool, 5);
        } else if (item === 'box_bday3') {
          const pool = cards.filter(c => c.birthday === true);
          if (pool.length === 0) return interaction.reply({ content: '🎂 No birthday cards are in the card pool yet!', ephemeral: true });
          pulled = pullMultiple(pool, 3);
        } else if (item === 'box_event2') {
          const pool = cards.filter(c => c.event && c.event.toLowerCase() === activeEvent.name.toLowerCase());
          if (pool.length === 0) return interaction.reply({ content: `🎉 No event cards found for **${activeEvent.name}**!`, ephemeral: true });
          pulled = pullMultiple(pool, 2);
        }

        user.balance -= price;
        user.cards.push(...pulled);
        rewardSummary = `📦 **Box Opened!** You received:\n` +
          pulled.map((c, i) => `**${i + 1}.** ${c.idol} (${c.group}) — *${c.era}* **[${c.rarity}]**`).join('\n');
      }

      saveDB(db);

      const embed = new EmbedBuilder()
        .setTitle('🛍️ Purchase Successful!')
        .setDescription(`${rewardSummary}\n\n**Remaining Balance:** ${user.balance} ${CURRENCY_NAME}`)
        .setColor(0x2ecc71);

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
        const slot = interaction.options.getInteger('slot');
        cardToView = user.cards[slot - 1];
        if (!cardToView) {
          return interaction.editReply(`❌ You don't have a card at slot **#${slot}** in your \`/inventory\`.`);
        }
        statusLabel = `Owned • Binder Slot #${slot}`;
      } else if (sub === 'missing') {
        const ownedIds = new Set(user.cards.map(c => c.id));
        const missingCards = cards.filter(c => !ownedIds.has(c.id));
        if (missingCards.length === 0) {
          return interaction.editReply('🎉 You own every card in the pool! No missing cards to view.');
        }

        const cardId = interaction.options.getString('card_id');
        if (cardId) {
          cardToView = missingCards.find(c => c.id === cardId);
          if (!cardToView) {
            return interaction.editReply(`❌ No missing card found with ID \`${cardId}\`. Use a valid Card ID from \`cards.js\`.`);
          }
        } else {
          cardToView = missingCards[Math.floor(Math.random() * missingCards.length)];
        }
        statusLabel = `Unowned Card (${missingCards.length} total missing)`;
      }
      try {
        const fullBuffer = await sharp(cardToView.image)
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
        if (interaction.deffered || interaction.replied){       
       return interaction.editReply(`⚠️ Found **${cardToView.idol}** (\`${cardToView.id}\`), but its image file (\`${cardToView.image}\`) could not be loaded on the server.`);
      }

    }
    if (interaction.commandName === 'give-tracks') {
      if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.reply({ content: '🚫 Only server staff can use this command.', ephemeral: true });
      }

      const db = loadDB();
      const targetUser = interaction.options.getUser('user');
      const amount = interaction.options.getInteger('amount');
      const targetProfile = getUser(db, targetUser.id);

      targetProfile.balance += amount;
      saveDB(db);

      return interaction.reply({
        content: `✅ Gave **${amount} ${CURRENCY_NAME}** to **${targetUser.username}** (New Balance: **${targetProfile.balance} ${CURRENCY_NAME}**).`
      });
    }

    // /SPAWN-CARD (Staff Only)
    if (interaction.commandName === 'spawn-card') {
      if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.reply({ content: '🚫 Only server staff can use this command.', ephemeral: true });
      }

      const cardId = interaction.options.getString('card_id');
      const card = cards.find(c => c.id === cardId);

      if (!card) {
        return interaction.reply({ content: `❌ No card found with ID \`${cardId}\`.`, ephemeral: true });
      }

      const embed = new EmbedBuilder()
        .setTitle(`✨ Event Drop: ${card.idol} — ${card.group}`)
        .setDescription(`**Era:** ${card.era}\n**Rarity:** ${card.rarity}`)
        .setImage(card.image)
        .setColor(0xf1c40f);

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`claim_${card.id}`)
          .setLabel('Claim Card')
          .setStyle(ButtonStyle.Primary)
      );

      return interaction.reply({ embeds: [embed], components: [row] });
    }
    // /TRADE
    if (interaction.commandName === 'trade') {
      const db = loadDB();
      const sender = getUser(db, interaction.user.id);
      const targetUser = interaction.options.getUser('user');
      const senderIndex = interaction.options.getInteger('your_card') - 1;
      const targetIndex = interaction.options.getInteger('their_card') - 1;

      if (targetUser.id === interaction.user.id || targetUser.bot) {
        return interaction.reply({ content: 'You cannot trade with yourself or a bot!', ephemeral: true });
      }

      const receiver = getUser(db, targetUser.id);
      const offeredCard = sender.cards[senderIndex];
      const requestedCard = receiver.cards[targetIndex];

      if (!offeredCard) {
        return interaction.reply({ content: `You don't have a card at slot **#${senderIndex + 1}** in your \`/inventory\`.`, ephemeral: true });
      }
      if (!requestedCard) {
        return interaction.reply({ content: `${targetUser.username} doesn't have a card at slot **#${targetIndex + 1}**.`, ephemeral: true });
      }

      const embed = new EmbedBuilder()
        .setTitle('🔄 Photocard Trade Offer')
        .setDescription(
          `**${(interaction.member?.displayName || interaction.user.displayName)}** offers:\n> ${offeredCard.idol} (${offeredCard.group}) [${offeredCard.rarity}]\n\n` +
          `In exchange for **${(targetUser.member?.displayName || targetUser.displayName)}**'s:\n> ${requestedCard.idol} (${requestedCard.group}) [${requestedCard.rarity}]`
        )
        .setColor(0xf1c40f);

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
    // INVENTORY
    if (interaction.commandName === 'inventory') {
      const db = loadDB();
      const userCards = db[interaction.user.id] || [];

      if (userCards.length === 0) {
        return interaction.reply({ content: 'Your binder is empty! Use `/drop` to get your first card.', ephemeral: true });
      }

      const cardList = userCards
        .map((c, index) => `**${index + 1}.** ${c.idol} (${c.group}) — *${c.era}* [${c.rarity}]`)
        .join('\n');

      const embed = new EmbedBuilder()
        .setTitle(`${(interaction.member?.displayName || interaction.user.displayName)}'s Photocard Binder`)
        .setDescription(cardList)
        .setColor(0x9b59b6);

      await interaction.reply({ embeds: [embed] });
    }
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
      ? `⏳ **/${name}** (${label}): Ready in **${formatTime(timeLeft)}**`
      : `✅ **/${name}** (${label}): **Ready now!**`;
  });

  const embed = new EmbedBuilder()
    .setTitle(`⏱️ ${(interaction.member?.displayName || interaction.user.displayName)}'s Cooldowns`)
       .setDescription(statusList.join('\n'))
    .setColor(0xe67e22);

    return interaction.reply({ embeds: [embed] });
  } // <-- 1. Closes /cooldowns
} // <-- 2. Closes if (interaction.isChatInputCommand())!
// Handle button clicks (1-3 drop claims, trades, & inventory pages)
if (interaction.isButton()) {
  // 1. Handle 1, 2, 3 drop claim buttons
  if (interaction.customId.startsWith('dropclaim_')) {
    const [, dropId, slotStr] = interaction.customId.split('_');
    const slot = parseInt(slotStr, 10);
    const dropData = activeDrops.get(dropId);

    if (!dropData) {
      return interaction.reply({ content: '⌛ This drop has already expired!', ephemeral: true });
    }

    const elapsed = Date.now() - dropData.createdAt;

    // Check 2-minute expiration
    if (elapsed > 2 * 60 * 1000) {
      activeDrops.delete(dropId);
      return interaction.reply({ content: '⌛ Time is up! This drop has expired.', ephemeral: true });
    }

    // Enforce 5-second priority for the person who ran /drop
    if (elapsed < 5000 && interaction.user.id !== dropData.dropperId) {
      const waitSec = Math.ceil((5000 - elapsed) / 1000);
      return interaction.reply({
        content: `⏳ Only <@${dropData.dropperId}> can claim during the first 5 seconds! Wait **${waitSec}s**.`,
        ephemeral: true
      });
    }

    // Load user & check claim cooldown BEFORE claiming
    const db = loadDB();
    const user = getUser(db, interaction.user.id);
    const now = Date.now();

    const claimTimeLeft = COOLDOWNS.claim - (now - (user.cooldowns.claim || 0));
    if (claimTimeLeft > 0) {
      return interaction.reply({
        content: `⏳ Your claim is on cooldown! Wait **${formatTime(claimTimeLeft)}** before claiming another card.`,
        ephemeral: true
      });
    }

    // Check if this specific card slot was already claimed
    if (dropData.claimedBy[slot]) {
      return interaction.reply({ content: `❌ Card **#${slot + 1}** was already claimed!`, ephemeral: true });
    }

    // Limit each player to 1 card per drop
    if (dropData.claimedBy.includes(interaction.user.id)) {
      return interaction.reply({ content: '⚠️ You already claimed a card from this drop!', ephemeral: true });
    }

    // Award the card and save the claim cooldown
    const claimedCard = dropData.cards[slot];
    dropData.claimedBy[slot] = interaction.user.id;
    user.cards.push(claimedCard);
    user.cooldowns.claim = now;
    saveDB(db);

    // Update buttons so claimed slots disable while unclaimed slots stay open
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
    return interaction.followUp({
      content: `🎉 **${(interaction.member?.displayName || interaction.user.displayName)}** claimed **#${slot + 1} — ${claimedCard.idol} (${claimedCard.group}) [${claimedCard.rarity}]**!`
    });
  }

  // 2. Handle Trade Accept / Decline buttons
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
      if (interaction.customId.startsWith('invpage_')) {
      const [, ownerId, targetPageStr] = interaction.customId.split('_');
       if (interaction.user.id !== ownerId) {
        return interaction.reply({ content: 'Run `/inventory` yourself to browse your own binder!', ephemeral: true });
      }

      const invSession = activeInventories.get(ownerId);
      if (!invSession) {
        return interaction.reply({ content: '⌛ This inventory session expired—run `/inventory` again!', ephemeral: true });
      }

      // UPDATE THESE 4 LINES INSIDE INVPAGE_:
      await interaction.deferUpdate();
      const targetPage = parseInt(targetPageStr, 10);
      const updatedPayload = await buildInventoryPage(invSession.username, ownerId, invSession.cards, targetPage);
      return interaction.editReply(updatedPayload);
    }
  
      if (interaction.user.id !== ownerId) {
        return interaction.reply({ content: 'Run `/inventory` yourself to browse your own binder!', ephemeral: true });
      }

      const invSession = activeInventories.get(ownerId);
      if (!invSession) {
        return interaction.reply({ content: '⌛ This inventory session expired—run `/inventory` again!', ephemeral: true });
      }

      const targetPage = parseInt(targetPageStr, 10);
      const updatedPayload = await buildInventoryPage(invSession.username, ownerId, invSession.cards, targetPage);
      return interaction.editReply(updatedPayload);
    } // <--- Closing brace for invpage_  
  }
});
process.on('unhandledRejection', (error) => {
  console.error('Unhandled promise rejection:', error);
});
const express = require('express');
const app = express();
app.get('/', (req, res) => res.send('Chris Bot is awake!'));
app.listen(process.env.PORT || 3000, () => console.log('Keep-alive server ready'));
async function startBot() {
  try {
    await mongoose.connect(process.env.MONGO_URI);
    console.log('✅ Connected to MongoDB Atlas!');

    const savedDoc = await BotData.findOne({ key: 'main_db' });
    if (savedDoc && savedDoc.data && Object.keys(savedDoc.data).length > 0) {
      dbCache = savedDoc.data;
      console.log('📦 Loaded saved player data from MongoDB!');
    } else if (fs.existsSync('./database.json')) {
      dbCache = JSON.parse(fs.readFileSync('./database.json', 'utf8'));
      saveDB(dbCache);
      console.log('🚚 Migrated local database.json to MongoDB!');
    }

    await client.login(process.env.DISCORD_TOKEN);
  } catch (err) {
    console.error('❌ Failed to start bot:', err);
  }
}
startBot();