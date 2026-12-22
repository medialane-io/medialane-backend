export const LEVELS: Array<{ level: number; name: string; xpRequired: number; badgeColor: string; description?: string }> = [

  { level: 1,  name: "Starter",     xpRequired: 0,       badgeColor: "#64748b", description: "Welcome to Medialane." },
  { level: 2,  name: "Explorer",    xpRequired: 100,     badgeColor: "#64748b" },
  { level: 3,  name: "Apprentice",  xpRequired: 250,     badgeColor: "#64748b" },
  { level: 4,  name: "Cadet",       xpRequired: 500,     badgeColor: "#64748b" },
  { level: 5,  name: "Artisan",     xpRequired: 900,     badgeColor: "#0ea5e9" },

  { level: 6,  name: "Voyager",     xpRequired: 1_400,   badgeColor: "#0ea5e9" },
  { level: 7,  name: "Fighter",     xpRequired: 2_100,   badgeColor: "#0ea5e9" },
  { level: 8,  name: "Navigator",   xpRequired: 3_000,   badgeColor: "#0ea5e9" },
  { level: 9,  name: "Ranger",      xpRequired: 4_200,   badgeColor: "#0ea5e9" },
  { level: 10, name: "Pirate",      xpRequired: 5_800,   badgeColor: "#0ea5e9" },
  { level: 11, name: "Warrior",     xpRequired: 7_800,   badgeColor: "#0ea5e9" },

  { level: 12, name: "Technician",  xpRequired: 10_500,  badgeColor: "#8b5cf6" },
  { level: 13, name: "Luminary",    xpRequired: 14_000,  badgeColor: "#8b5cf6" },
  { level: 14, name: "Knight",      xpRequired: 18_500,  badgeColor: "#8b5cf6" },
  { level: 15, name: "Samurai",     xpRequired: 24_000,  badgeColor: "#8b5cf6" },
  { level: 16, name: "Ninja",       xpRequired: 31_000,  badgeColor: "#8b5cf6" },
  { level: 17, name: "Virtuoso",    xpRequired: 40_000,  badgeColor: "#8b5cf6" },
  { level: 18, name: "Wizard",      xpRequired: 51_000,  badgeColor: "#8b5cf6" },
  { level: 19, name: "Paladin",     xpRequired: 65_000,  badgeColor: "#8b5cf6" },

  { level: 20, name: "Collector",   xpRequired: 82_000,  badgeColor: "#f59e0b" },
  { level: 21, name: "Hero",        xpRequired: 103_000, badgeColor: "#f59e0b" },
  { level: 22, name: "Master",      xpRequired: 130_000, badgeColor: "#f59e0b" },
  { level: 23, name: "Alchemist",   xpRequired: 163_000, badgeColor: "#f59e0b" },
  { level: 24, name: "Sage",        xpRequired: 203_000, badgeColor: "#f59e0b" },
  { level: 25, name: "Curator",     xpRequired: 253_000, badgeColor: "#f59e0b" },
  { level: 26, name: "Oracle",      xpRequired: 315_000, badgeColor: "#f59e0b" },
  { level: 27, name: "Superhero",   xpRequired: 390_000, badgeColor: "#f59e0b" },
  { level: 28, name: "Idol",        xpRequired: 480_000, badgeColor: "#f59e0b" },
  { level: 29, name: "Patron",      xpRequired: 590_000, badgeColor: "#f59e0b" },
  { level: 30, name: "Icon",        xpRequired: 720_000, badgeColor: "#f59e0b" },

  { level: 31, name: "Ethereal",    xpRequired: 880_000,   badgeColor: "#ec4899" },
  { level: 32, name: "Legend",      xpRequired: 1_070_000, badgeColor: "#ec4899" },
  { level: 33, name: "Masterpiece", xpRequired: 1_300_000, badgeColor: "#ec4899" },
  { level: 34, name: "Mythic",      xpRequired: 1_580_000, badgeColor: "#ec4899" },
  { level: 35, name: "Elite",       xpRequired: 1_920_000, badgeColor: "#ec4899" },

  { level: 36, name: "Sovereign",   xpRequired: 2_330_000, badgeColor: "#6366f1" },
  { level: 37, name: "Phantom",     xpRequired: 2_820_000, badgeColor: "#6366f1" },
  { level: 38, name: "Titan",       xpRequired: 3_400_000, badgeColor: "#6366f1" },
  { level: 39, name: "Visionary",   xpRequired: 4_080_000, badgeColor: "#6366f1" },
  { level: 40, name: "Celestial",   xpRequired: 4_880_000, badgeColor: "#6366f1" },
  { level: 41, name: "Immortal",    xpRequired: 5_820_000, badgeColor: "#6366f1" },
  { level: 42, name: "Renaissance", xpRequired: 6_920_000, badgeColor: "#6366f1" },

  { level: 43, name: "Phenomenon",  xpRequired: 8_200_000,  badgeColor: "#10b981" },
  { level: 44, name: "Architect",   xpRequired: 9_700_000,  badgeColor: "#10b981" },
  { level: 45, name: "Cosmic",      xpRequired: 11_500_000, badgeColor: "#10b981" },
  { level: 46, name: "Infinite",    xpRequired: 13_600_000, badgeColor: "#10b981" },
  { level: 47, name: "Singularity", xpRequired: 16_100_000, badgeColor: "#10b981" },
  { level: 48, name: "Transcendent",xpRequired: 19_000_000, badgeColor: "#10b981" },
  { level: 49, name: "Origin",      xpRequired: 22_500_000, badgeColor: "#10b981" },
  { level: 50, name: "Genesis",     xpRequired: 26_500_000, badgeColor: "#10b981", description: "The ultimate rank. You create worlds." },
];

// XP per action, read from Medialane contracts on-chain. dailyCap limits how many count per address per UTC day.
export const ACTIONS = [
  { type: "mint_asset",            label: "Mint an IP asset",            xp: 20,  dailyCap: 10 },
  { type: "create_collection",     label: "Create a collection",         xp: 50,  dailyCap: 5 },
  { type: "launch_launchpad",      label: "Launch Drop / POP / Edition", xp: 100, dailyCap: null },
  { type: "list_asset",            label: "List an asset",               xp: 5,   dailyCap: 20 },
  { type: "buy_asset",             label: "Buy an asset",                xp: 15,  dailyCap: 10 },
  { type: "make_offer",            label: "Make an offer",               xp: 8,   dailyCap: 15 },
  { type: "offer_accepted_seller", label: "Offer accepted (seller)",     xp: 20,  dailyCap: null },
  { type: "offer_accepted_buyer",  label: "Offer accepted (buyer)",      xp: 20,  dailyCap: null },
  { type: "claim_pop",             label: "Claim a POP",                 xp: 10,  dailyCap: null },
  { type: "claim_drop",            label: "Claim a Drop mint",           xp: 10,  dailyCap: null },
  { type: "comment",               label: "On-chain comment",            xp: 4,   dailyCap: 5 },
  { type: "launch_coin",           label: "Launch a coin",               xp: 150, dailyCap: null },
] as const;

export type ActionType = (typeof ACTIONS)[number]["type"];
