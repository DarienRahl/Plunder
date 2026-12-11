import { EventEmitter } from 'node:events';
import { createClient, EpicError } from './epic-client.js';
import {
  DEFAULT_SETTINGS,
  SETTINGS_FILE,
  STATE_FILE,
  currentShopPeriodStart,
  nextShopReset,
  randomBetween,
  readJson,
  sleep,
  writeJson,
} from './config.js';

const MAX_LOGS = 300;

const PIRATE_TITLES = ['Captain', 'Dread', 'Salty', 'Black', 'Red', 'One-Eyed', 'Cutlass', 'Scurvy', 'Barnacle', 'Kraken', 'Corsair', 'Peg-Leg', 'Swashbuckler', 'Mad', 'Iron'];
const PIRATE_FIRST = ['Jack', 'Anne', 'Morgan', 'Bonny', 'Flint', 'Silver', 'Vane', 'Rackham', 'Kidd', 'Teach', 'Calico', 'Rummy', 'Hawk', 'Marrow', 'Cordelia', 'Rosa', 'Sabella', 'Jim', 'Molly', 'Ned'];
const PIRATE_LAST = ['Sparrow', 'O’Malley', 'Blackwater', 'Storm', 'Gale', 'Marlow', 'Cordova', 'Reef', 'Hawkins', 'Bones', 'Graves', 'Hook', 'Bellamy', 'Morrow', 'Salt', 'Crow', 'Hart', 'Quill'];
const pick = (list) => list[Math.floor(Math.random() * list.length)];

export function randomPirateName() {
  return `${pick(PIRATE_TITLES)} ${pick(PIRATE_FIRST)} ${pick(PIRATE_LAST)}`;
}

function pickImage(node) {
  const images = Array.isArray(node.image) ? node.image : node.image ? [node.image] : [];
  for (const img of images) {
    if (!img || typeof img !== 'object') continue;
    const direct = img.lg || img.md || img.xl || img.sm || img.xs || img.tall || img.wide || img.url;
    if (direct) return direct;
    if (img.cosmo?.url) return img.cosmo.url;
  }
  // Some layouts ship an empty image object; the first included item's icon works.
  const fromFilter = Array.isArray(node.filterData) ? node.filterData.find((f) => f?.imageUrl)?.imageUrl : null;
  return fromFilter || '';
}

// Epic's internal names for what an offer contains. "MainItemTypeAndBonus"
// means the headline item plus a bonus cosmetic (the site shows "Outfit & Bonus").
const ASSET_LABELS = {
  outfit: 'Outfit',
  backbling: 'Back Bling',
  pickaxe: 'Pickaxe',
  emote: 'Emote',
  wrap: 'Wrap',
  itemwrap: 'Wrap',
  loadingscreen: 'Loading Screen',
  music: 'Jam Track',
  sparkssong: 'Jam Track',
  rmtpack: 'Real-money pack',
  glider: 'Glider',
  contrail: 'Contrail',
  skydivefp: 'Skydive Trail',
  spray: 'Spray',
  emoji: 'Emoji',
  toy: 'Toy',
  pet: 'Pet',
  petcarrier: 'Pet Carrier',
  vehicle: 'Vehicle',
  shoes: 'Kicks',
  wheels: 'Wheels',
  bodysuit: 'Bodysuit',
  sidekick: 'Sidekick',
  bundle: 'Bundle',
  dynamicbundle: 'Bundle',
  keytar: 'Keytar',
  bass: 'Bass',
  guitar: 'Guitar',
  drum: 'Drums',
  microphone: 'Microphone',
  deck: 'DJ Deck',
};
const TEMPLATE_LABELS = {
  AthenaCharacter: 'Outfit',
  AthenaBackpack: 'Back Bling',
  AthenaPickaxe: 'Pickaxe',
  AthenaDance: 'Emote',
  AthenaWrap: 'Wrap',
  AthenaLoadingScreen: 'Loading Screen',
  AthenaMusicPack: 'Jam Track',
  AthenaGlider: 'Glider',
  AthenaContrail: 'Contrail',
  AthenaSkyDiveContrail: 'Skydive Trail',
  AthenaSpray: 'Spray',
  EmojiItemDefinition: 'Emoji',
  AthenaToy: 'Toy',
  AthenaPet: 'Pet',
  AthenaPetCarrier: 'Pet Carrier',
  AthenaVehicle: 'Vehicle',
  AthenaSidekick: 'Sidekick',
};

const prettify = (s) =>
  String(s || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^[a-z]/, (c) => c.toUpperCase());

function mainAssetLabel(node) {
  const fromFilter = Array.isArray(node.filterData) ? node.filterData[0]?.assetType : null;
  if (fromFilter) return ASSET_LABELS[fromFilter] || prettify(fromFilter);
  const template = node.ownershipCalculationData?.itemGrantTemplateIds?.[0];
  if (template) {
    const cls = String(template).split(':')[0];
    return TEMPLATE_LABELS[cls] || prettify(cls);
  }
  return ASSET_LABELS[node.assetType] || prettify(node.assetType);
}

function typeLabel(node) {
  const main = mainAssetLabel(node);
  switch (node.offerMainType) {
    case 'MainItemTypeAndBonus':
      return `${main} & Bonus`;
    case 'MainItemType':
      return main;
    case 'PackAndBonus':
      return 'Pack & Bonus';
    case 'Pack':
      return 'Pack';
    case 'VehicleAndBonus':
      return 'Vehicle & Bonus';
    case 'Vehicle':
      return 'Vehicle';
    case 'rmtpack':
      return 'Real-money pack';
    case 'Bundle':
      return 'Bundle';
    default:
      return ASSET_LABELS[node.assetType] || prettify(node.assetType) || 'Item';
  }
}

// Epic answers a purchase of something already in the locker with
// "... AthenaPickaxe:pickaxe_x x 1 (exceeding the limit of 0)": the offer's
// purchase limit is used up, i.e. the item is owned. Not a real failure.
export function isAlreadyOwnedError(message) {
  return /exceeding the limit of 0/i.test(String(message || ''));
}

function grantIds(node) {
  const ids = node.ownershipCalculationData?.itemGrantTemplateIds;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id).map((id) => id.toLowerCase()) : [];
}

function parseOffers(catalog, attempted) {
  const map = new Map();
  const now = Date.now();

  const add = (node, section) => {
    const existing = map.get(node.offerId);
    if (existing) {
      if (section && !existing.sections.includes(section)) existing.sections.push(section);
      // The same offer can appear in several sections with different layouts; keep the first real image.
      if (!existing.image) existing.image = pickImage(node);
      return;
    }
    const pricing = node.pricing || {};
    const inDate = node.inDate ? Date.parse(node.inDate) : null;
    const outDate = node.outDate ? Date.parse(node.outDate) : null;
    const owned = node.ownershipStatus === 'owned';
    const currency = pricing.currencyType;
    const finalPrice = Number(pricing.finalPrice);
    const basePrice = Number(pricing.basePrice);
    const mtx = currency === 'MtxCurrency';
    const excluded = node.delilahExcluded === true;
    const inWindow = (!inDate || now >= inDate) && (!outDate || now <= outDate);
    const free = mtx && finalPrice === 0;
    const prev = attempted[node.offerId];
    // Claimed elsewhere in this run (a bundle), or Epic said it is already owned.
    const ownedLocally = prev?.status === 'owned' || (prev?.status === 'failed' && isAlreadyOwnedError(prev.error));

    let status;
    let reason = null;
    if (owned) {
      status = prev?.status === 'claimed' ? 'claimed' : 'owned';
    } else if (ownedLocally) {
      status = 'owned';
      reason = prev.reason || 'Already owned';
    } else if (!inWindow) {
      status = 'expired';
    } else if (excluded) {
      status = 'excluded';
      reason = 'Excluded from Pirate Shop';
    } else if (!mtx) {
      status = 'realmoney';
      reason = 'Real-money offer';
    } else if (!free) {
      status = 'paid';
      reason = `${finalPrice.toLocaleString('en-US')} V-Bucks`;
    } else if (prev?.status === 'claimed') {
      status = 'claimed';
    } else if (prev?.status === 'failed') {
      status = 'failed';
      reason = prev.error || 'Failed last time';
    } else {
      status = 'free';
    }

    map.set(node.offerId, {
      offerId: node.offerId,
      urlName: node.urlName,
      title: node.title,
      type: typeLabel(node),
      assetType: node.assetType || '',
      image: pickImage(node),
      color1: node.color1 || '#2a2f45',
      color2: node.color2 || '#121628',
      sections: section ? [section] : [],
      tags: Array.isArray(node.tags) ? node.tags : [],
      basePrice,
      finalPrice,
      currencyType: currency || '',
      owned: owned || ownedLocally,
      grants: grantIds(node),
      ownershipCount: node.ownershipCount ?? 0,
      excluded,
      inDate: node.inDate || null,
      outDate: node.outDate || null,
      hasVariants: !!node.hasVariants,
      multiSku: !!node.multiSku,
      eligible: !owned && !ownedLocally && free && !excluded && inWindow,
      status,
      reason,
      attemptedAt: prev?.at || null,
    });
  };

  const walk = (node, section) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n, section);
      return;
    }
    const sec = typeof node.displayName === 'string' && node.sectionID ? node.displayName.trim() : section;
    if (typeof node.offerId === 'string' && typeof node.title === 'string') {
      add(node, sec);
      return;
    }
    for (const v of Object.values(node)) walk(v, sec);
  };

  walk(catalog, null);
  return [...map.values()];
}

export class Plunderer extends EventEmitter {
  constructor({ loginProvider = null } = {}) {
    super();
    this.loginProvider = loginProvider;
    this.transport = null;
    this.rateLimitedUntil = 0;
    this.settings = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) };
    this.state = { attempted: {}, ...readJson(STATE_FILE, {}) };
    this.shop = null;
    this.auth = { state: 'unknown', checkedAt: null, error: null };
    this.run = null;
    this.nextCheck = Date.now() + 8000;
    this.loginBusy = false;
    this.authBlocked = false;
    this.activeAuthOperations = 0;
    this.authIdleWaiters = new Set();
    this.logoutPromise = null;
    this.logs = [];
    this.offerCache = new Map();
    this.timer = setInterval(() => this.tick().catch((err) => this.log('error', `Scheduler error: ${err.message}`)), 20000);
    this.timer.unref?.();
  }

  log(level, msg) {
    const entry = { level, msg, t: Date.now() };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOGS) this.logs.shift();
    this.emit('log', entry);
  }

  persistState() {
    writeJson(STATE_FILE, this.state);
  }

  persistSettings() {
    writeJson(SETTINGS_FILE, this.settings);
  }

  get isRunning() {
    return !!this.run;
  }

  get isLoggingOut() {
    return !!this.logoutPromise;
  }

  beginAuthenticatedOperation() {
    if (this.authBlocked) throw new EpicError('Not logged in to fortnite.com.', 'not_logged_in');
    this.activeAuthOperations++;
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      this.activeAuthOperations--;
      if (this.activeAuthOperations === 0) {
        for (const resolve of this.authIdleWaiters) resolve();
        this.authIdleWaiters.clear();
      }
    };
  }

  async withAuthenticatedOperation(operation) {
    const finish = this.beginAuthenticatedOperation();
    try {
      return await operation();
    } finally {
      finish();
    }
  }

  async waitForAuthenticatedOperations() {
    if (this.activeAuthOperations === 0) return;
    await new Promise((resolve) => this.authIdleWaiters.add(resolve));
  }

  clearAccountState() {
    this.shop = null;
    this.rawCatalog = null;
    this.offerCache.clear();
    this.rateLimitedUntil = 0;
    this.emit('shop', null);
  }

  resumeAuthentication() {
    if (this.logoutPromise) throw new Error('Logout is still in progress.');
    this.authBlocked = false;
  }

  async logout(clearCredentials) {
    if (this.logoutPromise) return this.logoutPromise;

    this.authBlocked = true;
    this.stop();
    this.clearAccountState();
    this.auth = { state: 'logged_out', checkedAt: Date.now(), error: null };
    this.emit('status', this.summary());

    const logoutPromise = (async () => {
      await this.waitForAuthenticatedOperations();
      try {
        await clearCredentials();
      } finally {
        // An operation that was already in flight may have repopulated these
        // fields while logout waited for it to finish.
        this.clearAccountState();
        this.auth = { state: 'logged_out', checkedAt: Date.now(), error: null };
      }
    })();
    this.logoutPromise = logoutPromise;
    try {
      await logoutPromise;
    } finally {
      this.logoutPromise = null;
      this.emit('status', this.summary());
    }
  }

  // Electron swaps in a transport backed by session.fetch; default is curl.
  setTransport(transport) {
    this.transport = transport;
  }

  noteRateLimit(err) {
    const seconds = err.retryAfter || 300;
    this.rateLimitedUntil = Date.now() + seconds * 1000;
    this.log('warn', `Epic is rate limiting requests. Pausing for ${Math.ceil(seconds / 60)} min before trying again.`);
    this.emit('status', this.summary());
  }

  // The catalog only changes at the daily reset, so a fetch from the current
  // shop day is as good as a fresh one. Claims are tracked locally in between.
  isShopFresh(now = Date.now()) {
    return !!this.shop && this.shop.fetchedAt >= currentShopPeriodStart(now);
  }

  // Always run shortly after the reset; the interval is only a safety net for
  // mid-day rotations or claims that failed last time.
  computeNextCheck(now = Date.now()) {
    const afterReset = nextShopReset(now) + 5 * 60_000;
    const interval = now + this.settings.intervalMinutes * 60_000;
    return Math.min(afterReset, interval);
  }

  async refreshShop(options = {}) {
    return this.withAuthenticatedOperation(() => this.refreshShopAuthenticated(options));
  }

  async refreshShopAuthenticated({ force = false } = {}) {
    if (!force && this.isShopFresh()) return this.shop;
    if (Date.now() < this.rateLimitedUntil) {
      throw new EpicError('Still backing off after a rate limit.', 'rate_limited', { retryAfter: (this.rateLimitedUntil - Date.now()) / 1000 });
    }
    try {
      const client = createClient({ transport: this.transport });
      const doc = await client.getShop();
      const root = doc.root?.data || {};
      const routeKey = Object.keys(doc).find((k) => k !== 'root' && k.startsWith('routes/item-shop._index'));
      const route = doc[routeKey]?.data || {};
      if (!root.isLoggedIn) throw new EpicError('Not logged in to fortnite.com.', 'not_logged_in');
      const offers = parseOffers(route.catalog, this.state.attempted);
      this.rawCatalog = route.catalog;
      const profile = root.fortniteProfile || {};
      const override = profile.profile?.stats?.attributes?.in_app_purchases?.purchaseProcessingOverride || {};
      this.shop = {
        fetchedAt: Date.now(),
        shopId: route.catalog?.id || null,
        offers,
        account: {
          displayName: root.accountInfo?.displayName || null,
          vbucks: profile.vbucksWallet?.balance ?? null,
          delilah: profile.delilahTokens || {},
          pirateUntil: override.delilahShopUntil || null,
        },
      };
      this.auth = { state: 'ok', checkedAt: Date.now(), error: null };
      this.emit('shop', this.shop);
      this.emit('status', this.summary());
      return this.shop;
    } catch (err) {
      if (err.code === 'not_logged_in') {
        this.auth = { state: 'logged_out', checkedAt: Date.now(), error: err.message };
        this.emit('status', this.summary());
      } else if (err.code === 'rate_limited') {
        this.noteRateLimit(err);
      }
      throw err;
    }
  }

  progress() {
    if (!this.run) return null;
    const { id, source, total, done, ok, owned, failed, startedAt, stopped, sessionExpired, current } = this.run;
    return { id, source, total, done, ok, owned, failed, startedAt, stopped, sessionExpired, current, finished: !!this.run.finishedAt };
  }

  // Raw catalog node for one offer, for debugging fields the parser drops.
  findRawOffer(title) {
    let found = null;
    const walk = (n) => {
      if (found || !n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(walk);
      if (n.title === title && n.offerId) {
        found = n;
        return;
      }
      for (const v of Object.values(n)) walk(v);
    };
    walk(this.rawCatalog);
    return found;
  }

  // Offer detail page data (media, included items, tagline), cached for a few hours.
  async getOffer(urlName) {
    return this.withAuthenticatedOperation(() => this.getOfferAuthenticated(urlName));
  }

  async getOfferAuthenticated(urlName) {
    if (!/^[a-z0-9-]+$/i.test(urlName)) throw new EpicError('Bad offer name.', 'http');
    const cached = this.offerCache.get(urlName);
    if (cached && Date.now() - cached.at < 6 * 60 * 60_000) return cached.data;
    const client = createClient({ transport: this.transport });
    const doc = await client.getOffer(urlName);
    const route = Object.entries(doc).find(([k]) => k !== 'root')?.[1];
    const item = route?.data?.item || null;
    if (!item) throw new EpicError('Offer not found.', 'http');
    this.offerCache.set(urlName, { at: Date.now(), data: item });
    return item;
  }

  summary(session = null) {
    const offers = this.shop?.offers || [];
    const counts = {
      total: offers.length,
      free: offers.filter((o) => o.status === 'free').length,
      claimed: offers.filter((o) => o.status === 'claimed').length,
      failed: offers.filter((o) => o.status === 'failed').length,
      owned: offers.filter((o) => o.status === 'owned').length,
      paid: offers.filter((o) => o.status === 'paid').length,
      excluded: offers.filter((o) => o.status === 'excluded').length,
      realmoney: offers.filter((o) => o.status === 'realmoney').length,
      expired: offers.filter((o) => o.status === 'expired').length,
    };
    return {
      auth: this.auth,
      account: this.shop?.account || null,
      session,
      shopFetchedAt: this.shop?.fetchedAt || null,
      counts,
      settings: this.settings,
      run: this.progress(),
      rateLimitedUntil: this.rateLimitedUntil > Date.now() ? this.rateLimitedUntil : null,
      nextCheck: this.settings.auto && !this.authBlocked ? this.nextCheck : null,
      nextReset: nextShopReset(),
      loginBusy: this.loginBusy,
      now: Date.now(),
    };
  }

  async runRedeem(options = {}) {
    return this.withAuthenticatedOperation(() => this.runRedeemAuthenticated(options));
  }

  async runRedeemAuthenticated({ offerIds = null, retryFailed = true, source = 'manual' } = {}) {
    if (this.run) throw new Error('A plunder run is already in progress.');
    const shop = await this.refreshShop();
    let targets = shop.offers.filter((o) => o.eligible);
    if (Array.isArray(offerIds) && offerIds.length) targets = targets.filter((o) => offerIds.includes(o.offerId));
    if (!retryFailed) targets = targets.filter((o) => !this.state.attempted[o.offerId]);
    targets = targets.filter((o) => !['claimed', 'owned'].includes(this.state.attempted[o.offerId]?.status));
    // Bundles first: claiming a bundle usually makes its single items owned too.
    targets.sort((a, b) => (a.type === 'Bundle' ? 0 : 1) - (b.type === 'Bundle' ? 0 : 1));

    this.run = {
      id: Date.now().toString(36),
      source,
      total: targets.length,
      done: 0,
      ok: 0,
      owned: 0,
      failed: 0,
      startedAt: Date.now(),
      finishedAt: null,
      stopped: false,
      sessionExpired: false,
      current: null,
    };

    const label = source === 'auto' ? 'Auto-plunder' : 'Plunder';
    if (targets.length === 0) {
      this.log('info', `${label}: nothing new to claim. All the free stuff is already yours.`);
      this.run.finishedAt = Date.now();
      this.emit('progress', { ...this.run, finished: true, current: null });
      this.run = null;
      this.emit('status', this.summary());
      return { total: 0, ok: 0, failed: 0 };
    }
    this.log('info', `${label}: claiming ${targets.length} free item${targets.length === 1 ? '' : 's'}. Bundles go first.`);
    this.emit('progress', this.progress());

    const client = createClient({ transport: this.transport });
    const { minDelayMs, maxDelayMs } = this.settings;
    // Item template ids granted during this run. A bundle grants its items, so
    // the single offers for those items must not be bought again.
    const granted = new Set();

    try {
      for (const offer of targets) {
        if (this.run.stopped) break;
        if (offer.grants?.length && offer.grants.every((id) => granted.has(id))) {
          this.markOwned(offer, 'Included in a bundle claimed just now');
          this.log('info', `Skipped: ${offer.title} (already granted by a bundle)`);
          this.run.done++;
          this.run.owned++;
          this.emit('progress', this.progress());
          this.emit('shop', this.shop);
          continue;
        }
        this.run.current = { offerId: offer.offerId, title: offer.title, image: offer.image };
        this.emit('progress', this.progress());

        let result = null;
        let lastError = null;
        for (let attempt = 1; attempt <= 2; attempt++) {
          if (this.run.stopped) break;
          try {
            result = await client.purchase(offer.offerId, offer.finalPrice);
            lastError = null;
            break;
          } catch (err) {
            lastError = err;
            if (err.code === 'rate_limited' && attempt === 1) {
              this.log('warn', 'Epic is rate limiting us. Waiting 60s, then trying again.');
              await sleep(60_000);
              if (this.run.stopped) break;
              continue;
            }
            break;
          }
        }

        if (this.run.stopped && !result) break;

        const rejection = lastError ? lastError.message : result && !result.ok ? result.error || 'Epic rejected the purchase.' : null;
        if (rejection && isAlreadyOwnedError(rejection)) {
          this.run.owned++;
          this.markOwned(offer, 'Already owned');
          this.log('info', `Already owned: ${offer.title}`);
        } else if (lastError) {
          this.run.failed++;
          this.state.attempted[offer.offerId] = {
            status: 'failed',
            title: offer.title,
            type: offer.type,
            at: Date.now(),
            error: lastError.message,
          };
          this.log('error', `Failed: ${offer.title} (${lastError.message})`);
          if (lastError.code === 'not_logged_in') {
            this.run.sessionExpired = true;
            this.run.stopped = true;
            this.auth = { state: 'logged_out', checkedAt: Date.now(), error: lastError.message };
            this.log('warn', 'Session expired. Log in again to keep going.');
          } else if (lastError.code === 'rate_limited') {
            this.noteRateLimit(lastError);
            this.run.stopped = true;
            this.run.rateLimited = true;
          }
        } else if (result.ok) {
          this.run.ok++;
          this.state.attempted[offer.offerId] = {
            status: 'claimed',
            title: offer.title,
            type: offer.type,
            at: Date.now(),
            loot: result.loot,
          };
          for (const id of offer.grants || []) granted.add(id);
          for (const id of result.loot || []) if (typeof id === 'string') granted.add(id.toLowerCase());
          this.log('success', `Claimed: ${offer.title}${result.loot?.length ? ` (${result.loot.length} item${result.loot.length === 1 ? '' : 's'})` : ''}`);
          this.emit('claimed', { offerId: offer.offerId, title: offer.title });
        } else {
          this.run.failed++;
          const msg = result.error || 'Epic rejected the purchase.';
          this.state.attempted[offer.offerId] = {
            status: 'failed',
            title: offer.title,
            type: offer.type,
            at: Date.now(),
            error: msg,
          };
          this.log('error', `Failed: ${offer.title} (${msg})`);
        }

        this.persistState();
        this.applyAttempt(offer.offerId);
        this.run.done++;
        this.emit('progress', this.progress());
        this.emit('shop', this.shop);

        if (this.run.done < targets.length && !this.run.stopped) {
          await sleep(randomBetween(minDelayMs, maxDelayMs));
        }
      }
    } finally {
      this.run.finishedAt = Date.now();
      this.run.current = null;
      const finished = this.run;
      this.run = null;
      this.emit('progress', { ...finished, finished: true, current: null });
      const suffix = finished.sessionExpired ? ' (session expired)' : finished.rateLimited ? ' (rate limited)' : finished.stopped ? ' (stopped early)' : '';
      this.log(
        'info',
        `${label} done. ${finished.ok} claimed, ${finished.owned} already owned, ${finished.failed} failed, ${finished.done} of ${finished.total} processed${suffix}.`,
      );
      this.nextCheck = this.computeNextCheck();
      this.emit('status', this.summary());
      return { total: finished.total, ok: finished.ok, failed: finished.failed };
    }
  }

  // Mirror a recorded attempt onto the live shop offer the UI shows.
  applyAttempt(offerId) {
    const attempt = this.state.attempted[offerId];
    const live = this.shop?.offers.find((o) => o.offerId === offerId);
    if (!attempt || !live) return;
    live.status = attempt.status;
    live.attemptedAt = attempt.at;
    live.reason = attempt.error || attempt.reason || null;
    if (attempt.status === 'owned') {
      live.owned = true;
      live.eligible = false;
    }
  }

  markOwned(offer, reason) {
    this.state.attempted[offer.offerId] = {
      status: 'owned',
      title: offer.title,
      type: offer.type,
      at: Date.now(),
      reason,
    };
    this.persistState();
    this.applyAttempt(offer.offerId);
  }

  stop() {
    if (!this.run) return false;
    this.run.stopped = true;
    this.log('warn', 'Stopping after the current item.');
    return true;
  }

  async setSettings(patch) {
    if (typeof patch.auto === 'boolean') this.settings.auto = patch.auto;
    if (Number.isFinite(patch.intervalMinutes)) this.settings.intervalMinutes = Math.min(1440, Math.max(60, patch.intervalMinutes));
    if (Number.isFinite(patch.minDelayMs)) this.settings.minDelayMs = Math.min(60000, Math.max(1000, patch.minDelayMs));
    if (Number.isFinite(patch.maxDelayMs)) this.settings.maxDelayMs = Math.min(120000, Math.max(this.settings.minDelayMs, patch.maxDelayMs));
    if (['real', 'blur', 'pirate'].includes(patch.privacy)) this.settings.privacy = patch.privacy;
    if (typeof patch.alias === 'string' && patch.alias.trim()) this.settings.alias = patch.alias.trim().slice(0, 40);
    if (patch.regenerateAlias || (this.settings.privacy === 'pirate' && !this.settings.alias)) {
      this.settings.alias = randomPirateName();
    }
    this.nextCheck = Date.now() + 5000;
    this.persistSettings();
    this.emit('status', this.summary());
    return this.settings;
  }

  async tick() {
    if (!this.settings.auto || this.authBlocked || this.run || this.loginBusy) return;
    if (Date.now() < this.nextCheck) return;
    this.nextCheck = this.computeNextCheck();
    if (Date.now() < this.rateLimitedUntil) {
      this.emit('status', this.summary());
      return;
    }
    this.emit('status', this.summary());
    try {
      const shop = await this.refreshShop();
      const fresh = shop.offers.filter((o) => o.eligible && !this.state.attempted[o.offerId]);
      if (fresh.length === 0) {
        this.log('info', `Auto-plunder: checked the shop, nothing new (${shop.offers.length} offers).`);
        return;
      }
      await this.runRedeem({ retryFailed: false, source: 'auto' });
    } catch (err) {
      if (err.code === 'not_logged_in') this.log('warn', 'Auto-plunder is paused until you log in again.');
      else if (err.code === 'rate_limited') this.noteRateLimit(err);
      else this.log('error', `Auto-plunder error: ${err.message}`);
    }
  }

  async login() {
    if (this.loginBusy) throw new Error('A login window is already open.');
    if (this.logoutPromise) throw new Error('Logout is still in progress.');
    this.loginBusy = true;
    this.emit('status', this.summary());
    try {
      const provider = this.loginProvider || (await import('./login.js')).launchLogin;
      const result = await provider({
        onStatus: (msg, level) => this.log(level || 'info', msg),
      });
      if (result.ok && !this.logoutPromise) {
        this.authBlocked = false;
        try {
          await this.refreshShop({ force: true });
          if (this.settings.auto) this.nextCheck = Date.now() + 5000;
          this.log('success', `Logged in${this.shop?.account?.displayName ? ` as ${this.shop.account.displayName}` : ''}.`);
        } catch (err) {
          this.log('error', `Saved the session but couldn't load the shop: ${err.message}`);
        }
      }
      return result;
    } finally {
      this.loginBusy = false;
      this.emit('status', this.summary());
    }
  }
}
