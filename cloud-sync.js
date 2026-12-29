(function (global) {
  'use strict';

  var SUPABASE_CDN_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
  var LB_PER_KG = 2.20462;
  var SESSION_HINT_KEY = 'apex_cloud_session_hint';
  var SYNC_META_PREFIX = 'apex_cloud_sync_meta_v1:';
  var PUSH_DEBOUNCE_MS = 3000;
  var UPSERT_BATCH_SIZE = 50;
  var KEY_SEP = '\u0000';

  var AUTH_QUERY_KEYS = {
    code: true,
    state: true,
    error: true,
    error_code: true,
    error_description: true,
    type: true,
    token_hash: true
  };

  var AUTH_HASH_KEYS = {
    access_token: true,
    refresh_token: true,
    expires_in: true,
    expires_at: true,
    token_type: true,
    type: true,
    provider_token: true,
    provider_refresh_token: true,
    error: true,
    error_code: true,
    error_description: true
  };

  // ==================== ENVIRONMENT HELPERS ====================

  function getRoot() {
    return typeof window !== 'undefined' ? window : global;
  }

  function getStorage() {
    var root = getRoot();
    if (root && root.localStorage) return root.localStorage;
    if (typeof localStorage !== 'undefined') return localStorage;
    return null;
  }

  function getLocation() {
    var root = getRoot();
    if (root && root.location) return root.location;
    if (typeof location !== 'undefined') return location;
    return null;
  }

  function getHistory() {
    var root = getRoot();
    if (root && root.history) return root.history;
    if (typeof history !== 'undefined') return history;
    return null;
  }

  function getNavigator() {
    var root = getRoot();
    if (root && root.navigator) return root.navigator;
    if (typeof navigator !== 'undefined') return navigator;
    return null;
  }

  function getDocument() {
    var root = getRoot();
    if (root && root.document) return root.document;
    if (typeof document !== 'undefined') return document;
    return null;
  }

  function getApexApp() {
    var root = getRoot();
    if (root && root.ApexApp) return root.ApexApp;
    if (typeof ApexApp !== 'undefined') return ApexApp;
    return null;
  }

  function getGlobalConfig() {
    var root = getRoot();
    if (root && root.APEX_CLOUD_CONFIG) return root.APEX_CLOUD_CONFIG;
    if (typeof APEX_CLOUD_CONFIG !== 'undefined') return APEX_CLOUD_CONFIG;
    return null;
  }

  function isOffline() {
    var nav = getNavigator();
    return Boolean(nav && nav.onLine === false);
  }

  function safeSetTimeout(fn, ms) {
    var root = getRoot();
    var st = (root && typeof root.setTimeout === 'function')
      ? root.setTimeout
      : (typeof setTimeout === 'function' ? setTimeout : null);
    return st ? st(fn, ms) : null;
  }

  function safeClearTimeout(id) {
    if (id === null || id === undefined) return;
    var root = getRoot();
    var ct = (root && typeof root.clearTimeout === 'function')
      ? root.clearTimeout
      : (typeof clearTimeout === 'function' ? clearTimeout : null);
    if (ct) ct(id);
  }

  // ==================== PURE DATA & UNIT HELPERS ====================

  function deepClone(val) {
    if (val === null || val === undefined || typeof val !== 'object') {
      return val;
    }
    if (Array.isArray(val)) {
      var arr = new Array(val.length);
      for (var i = 0; i < val.length; i++) {
        arr[i] = deepClone(val[i]);
      }
      return arr;
    }
    var out = {};
    var keys = Object.keys(val);
    for (var k = 0; k < keys.length; k++) {
      var key = keys[k];
      if (val[key] !== undefined) {
        out[key] = deepClone(val[key]);
      }
    }
    return out;
  }

  function toTimestamp(v) {
    var n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  function toKg(value, fromUnit) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return value;
    if (fromUnit !== 'lbs') return value;
    return +(value / LB_PER_KG).toFixed(4);
  }

  function fromKg(value, toUnit, mode) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return value;
    if (toUnit !== 'lbs') return value;
    if (mode === 'int') return Math.round(value * LB_PER_KG);
    return +(value * LB_PER_KG).toFixed(1);
  }

  function recordKey(collection, recordId) {
    return String(collection) + KEY_SEP + String(recordId);
  }

  function convertExercisesWeight(exercises, direction, unit) {
    if (!Array.isArray(exercises)) return;
    for (var i = 0; i < exercises.length; i++) {
      var ex = exercises[i];
      if (!ex || !Array.isArray(ex.sets)) continue;
      for (var j = 0; j < ex.sets.length; j++) {
        var s = ex.sets[j];
        if (!s || typeof s.weight !== 'number' || !Number.isFinite(s.weight)) continue;
        s.weight = direction === 'toKg'
          ? toKg(s.weight, unit)
          : fromKg(s.weight, unit);
      }
    }
  }

  function sortOrderedRecords(list) {
    return list.slice().sort(function (a, b) {
      var ao = a.data && typeof a.data.order === 'number' && Number.isFinite(a.data.order)
        ? a.data.order
        : Number.MAX_SAFE_INTEGER;
      var bo = b.data && typeof b.data.order === 'number' && Number.isFinite(b.data.order)
        ? b.data.order
        : Number.MAX_SAFE_INTEGER;
      if (ao !== bo) return ao - bo;
      if (a.updated_at !== b.updated_at) return a.updated_at - b.updated_at;
      return String(a.record_id).localeCompare(String(b.record_id));
    });
  }

  // ==================== PURE MERGE ENGINE (window.ApexSyncMerge) ====================

  function stateToRecords(state) {
    if (!state || typeof state !== 'object') return [];

    var unit = (state.profile && state.profile.unit === 'lbs') ? 'lbs' : 'kg';
    var byKey = Object.create(null);

    function putLive(collection, recordId, data, updatedAt) {
      var idStr = String(recordId);
      var key = recordKey(collection, idStr);
      var rec = {
        collection: collection,
        record_id: idStr,
        data: data,
        updated_at: toTimestamp(updatedAt),
        deleted: false
      };
      var prev = byKey[key];
      if (!prev || rec.updated_at >= prev.updated_at) {
        byKey[key] = rec;
      }
    }

    // 1. profile (singleton)
    if (state.profile && typeof state.profile === 'object') {
      var profData = deepClone(state.profile);
      var profTs = toTimestamp(profData.updatedAt);
      delete profData.updatedAt;
      if (typeof profData.weight === 'number' && Number.isFinite(profData.weight)) {
        profData.weight = toKg(profData.weight, unit);
      }
      putLive('profile', 'profile', profData, profTs);
    }

    // 2. settings (singleton)
    if (
      Object.prototype.hasOwnProperty.call(state, 'autoTimer') ||
      Object.prototype.hasOwnProperty.call(state, 'activeDayIndex') ||
      Object.prototype.hasOwnProperty.call(state, 'settingsUpdatedAt')
    ) {
      var activeDayIdx = Number(state.activeDayIndex);
      var settingsData = {
        autoTimer: Boolean(state.autoTimer),
        activeDayIndex: Number.isFinite(activeDayIdx) && activeDayIdx >= 0 ? Math.floor(activeDayIdx) : 0
      };
      putLive('settings', 'settings', settingsData, toTimestamp(state.settingsUpdatedAt));
    }

    // 3. days[]
    if (Array.isArray(state.days)) {
      for (var d = 0; d < state.days.length; d++) {
        var day = state.days[d];
        if (!day || typeof day !== 'object' || !day.id) continue;
        var dayData = deepClone(day);
        var dayTs = toTimestamp(dayData.updatedAt);
        delete dayData.updatedAt;
        dayData.order = d;
        convertExercisesWeight(dayData.exercises, 'toKg', unit);
        putLive('days', day.id, dayData, dayTs);
      }
    }

    // 4. history[]
    if (Array.isArray(state.history)) {
      for (var h = 0; h < state.history.length; h++) {
        var sess = state.history[h];
        if (!sess || typeof sess !== 'object' || !sess.id) continue;
        var sessData = deepClone(sess);
        var sessTs = toTimestamp(sessData.updatedAt);
        delete sessData.updatedAt;
        if (typeof sessData.totalVolume === 'number' && Number.isFinite(sessData.totalVolume)) {
          sessData.totalVolume = toKg(sessData.totalVolume, unit);
        }
        convertExercisesWeight(sessData.exercises, 'toKg', unit);
        putLive('history', sess.id, sessData, sessTs);
      }
    }

    // 5. bodyweightLogs[]
    if (Array.isArray(state.bodyweightLogs)) {
      for (var b = 0; b < state.bodyweightLogs.length; b++) {
        var bw = state.bodyweightLogs[b];
        if (!bw || typeof bw !== 'object' || !bw.dateISO) continue;
        var bwData = deepClone(bw);
        var bwTs = toTimestamp(bwData.updatedAt);
        delete bwData.updatedAt;
        if (typeof bwData.weight === 'number' && Number.isFinite(bwData.weight)) {
          bwData.weight = toKg(bwData.weight, unit);
        }
        putLive('bodyweight', bw.dateISO, bwData, bwTs);
      }
    }

    // 6. nutritionLogs[dateISO][]
    if (state.nutritionLogs && typeof state.nutritionLogs === 'object') {
      var dates = Object.keys(state.nutritionLogs);
      for (var di = 0; di < dates.length; di++) {
        var dateISO = dates[di];
        var entries = state.nutritionLogs[dateISO];
        if (!Array.isArray(entries)) continue;
        for (var ei = 0; ei < entries.length; ei++) {
          var entry = entries[ei];
          if (!entry || typeof entry !== 'object' || !entry.id) continue;
          var entryData = deepClone(entry);
          var entryTs = toTimestamp(entryData.updatedAt);
          delete entryData.updatedAt;
          entryData.dateISO = String(dateISO);
          putLive('nutrition', entry.id, entryData, entryTs);
        }
      }
    }

    // 7. mealPresets[]
    if (Array.isArray(state.mealPresets)) {
      for (var m = 0; m < state.mealPresets.length; m++) {
        var preset = state.mealPresets[m];
        if (!preset || typeof preset !== 'object' || !preset.id) continue;
        var presetData = deepClone(preset);
        var presetTs = toTimestamp(presetData.updatedAt);
        delete presetData.updatedAt;
        presetData.order = m;
        putLive('mealPresets', preset.id, presetData, presetTs);
      }
    }

    // 8. prs[liftName]
    if (state.prs && typeof state.prs === 'object') {
      var prsUpdatedAt = (state.prsUpdatedAt && typeof state.prsUpdatedAt === 'object')
        ? state.prsUpdatedAt
        : {};
      var lifts = Object.keys(state.prs);
      for (var li = 0; li < lifts.length; li++) {
        var liftName = lifts[li];
        var val = state.prs[liftName];
        if (typeof val !== 'number' || !Number.isFinite(val)) continue;
        putLive('prs', liftName, { value: toKg(val, unit) }, toTimestamp(prsUpdatedAt[liftName]));
      }
    }

    // 9. tombstones[]
    if (Array.isArray(state.tombstones)) {
      for (var t = 0; t < state.tombstones.length; t++) {
        var tomb = state.tombstones[t];
        if (!tomb || typeof tomb !== 'object' || !tomb.collection || !tomb.id) continue;
        var col = String(tomb.collection);
        var idStr = String(tomb.id);
        var tombTs = toTimestamp(tomb.deletedAt);
        var key = recordKey(col, idStr);
        var existing = byKey[key];
        if (!existing || tombTs >= existing.updated_at) {
          byKey[key] = {
            collection: col,
            record_id: idStr,
            data: {},
            updated_at: tombTs,
            deleted: true
          };
        }
      }
    }

    var result = [];
    var allKeys = Object.keys(byKey);
    for (var i = 0; i < allKeys.length; i++) {
      result.push(byKey[allKeys[i]]);
    }
    return result;
  }

  function normalizeRecord(rec) {
    return {
      collection: String(rec.collection),
      record_id: String(rec.record_id),
      data: rec.deleted ? {} : deepClone(rec.data && typeof rec.data === 'object' ? rec.data : {}),
      updated_at: toTimestamp(rec.updated_at),
      deleted: Boolean(rec.deleted)
    };
  }

  function mergeRecords(localRecords, remoteRecords) {
    var byKey = Object.create(null);

    if (Array.isArray(localRecords)) {
      for (var i = 0; i < localRecords.length; i++) {
        var lr = localRecords[i];
        if (!lr || !lr.collection || lr.record_id === undefined || lr.record_id === null || lr.record_id === '') continue;
        var normL = normalizeRecord(lr);
        var keyL = recordKey(normL.collection, normL.record_id);
        var prevL = byKey[keyL];
        if (!prevL || normL.updated_at >= prevL.updated_at) {
          byKey[keyL] = normL;
        }
      }
    }

    if (Array.isArray(remoteRecords)) {
      for (var j = 0; j < remoteRecords.length; j++) {
        var rr = remoteRecords[j];
        if (!rr || !rr.collection || rr.record_id === undefined || rr.record_id === null || rr.record_id === '') continue;
        var normR = normalizeRecord(rr);
        var keyR = recordKey(normR.collection, normR.record_id);
        var prevR = byKey[keyR];
        // Newest updated_at wins; tie -> remote wins (>=)
        if (!prevR || normR.updated_at >= prevR.updated_at) {
          byKey[keyR] = normR;
        }
      }
    }

    var merged = [];
    var keys = Object.keys(byKey);
    for (var k = 0; k < keys.length; k++) {
      merged.push(byKey[keys[k]]);
    }
    return merged;
  }

  function recordsToState(baseState, records) {
    var base = (baseState && typeof baseState === 'object') ? deepClone(baseState) : {};
    var list = Array.isArray(records) ? records : [];

    // Deduplicate records first in case caller passes unsorted/duplicate entries
    var deduped = mergeRecords([], list);

    var profileRec = null;
    var settingsRec = null;
    var dayRecs = [];
    var historyRecs = [];
    var bodyweightRecs = [];
    var nutritionRecs = [];
    var presetRecs = [];
    var prRecs = [];
    var tombstones = [];

    for (var i = 0; i < deduped.length; i++) {
      var rec = deduped[i];
      if (rec.deleted) {
        tombstones.push({
          collection: rec.collection,
          id: rec.record_id,
          deletedAt: rec.updated_at
        });
        continue;
      }

      switch (rec.collection) {
        case 'profile':
          if (rec.record_id === 'profile') profileRec = rec;
          break;
        case 'settings':
          if (rec.record_id === 'settings') settingsRec = rec;
          break;
        case 'days':
          dayRecs.push(rec);
          break;
        case 'history':
          historyRecs.push(rec);
          break;
        case 'bodyweight':
          bodyweightRecs.push(rec);
          break;
        case 'nutrition':
          nutritionRecs.push(rec);
          break;
        case 'mealPresets':
          presetRecs.push(rec);
          break;
        case 'prs':
          prRecs.push(rec);
          break;
        default:
          break;
      }
    }

    // Target display unit comes from baseState.profile.unit per contract
    var targetUnit = 'kg';
    if (base.profile && (base.profile.unit === 'kg' || base.profile.unit === 'lbs')) {
      targetUnit = base.profile.unit;
    } else if (profileRec && profileRec.data && (profileRec.data.unit === 'kg' || profileRec.data.unit === 'lbs')) {
      targetUnit = profileRec.data.unit;
    }

    // 1. profile
    if (profileRec) {
      var nextProfile = base.profile && typeof base.profile === 'object' ? deepClone(base.profile) : {};
      var pKeys = Object.keys(profileRec.data);
      for (var pk = 0; pk < pKeys.length; pk++) {
        nextProfile[pKeys[pk]] = deepClone(profileRec.data[pKeys[pk]]);
      }
      if (typeof nextProfile.weight === 'number' && Number.isFinite(nextProfile.weight)) {
        nextProfile.weight = fromKg(nextProfile.weight, targetUnit);
      }
      nextProfile.unit = targetUnit;
      nextProfile.updatedAt = profileRec.updated_at;
      base.profile = nextProfile;
    } else if (base.profile && typeof base.profile === 'object') {
      base.profile.unit = targetUnit;
    }

    // 2. days (preserve order via data.order)
    var orderedDays = sortOrderedRecords(dayRecs);
    var days = [];
    for (var d = 0; d < orderedDays.length; d++) {
      var dRec = orderedDays[d];
      var dayObj = deepClone(dRec.data);
      delete dayObj.order;
      dayObj.id = dRec.record_id;
      dayObj.updatedAt = dRec.updated_at;
      convertExercisesWeight(dayObj.exercises, 'fromKg', targetUnit);
      days.push(dayObj);
    }
    base.days = days;

    // 3. settings
    if (settingsRec) {
      base.autoTimer = Boolean(settingsRec.data.autoTimer);
      var idx = Number(settingsRec.data.activeDayIndex);
      base.activeDayIndex = Number.isFinite(idx) && idx >= 0 ? Math.floor(idx) : 0;
      base.settingsUpdatedAt = settingsRec.updated_at;
    }
    if (days.length > 0 && (typeof base.activeDayIndex !== 'number' || base.activeDayIndex < 0 || base.activeDayIndex >= days.length)) {
      base.activeDayIndex = 0;
    }

    // 4. history
    var history = [];
    for (var h = 0; h < historyRecs.length; h++) {
      var hRec = historyRecs[h];
      var sessObj = deepClone(hRec.data);
      sessObj.id = hRec.record_id;
      sessObj.updatedAt = hRec.updated_at;
      if (typeof sessObj.totalVolume === 'number' && Number.isFinite(sessObj.totalVolume)) {
        sessObj.totalVolume = fromKg(sessObj.totalVolume, targetUnit, 'int');
      }
      convertExercisesWeight(sessObj.exercises, 'fromKg', targetUnit);
      history.push(sessObj);
    }
    history.sort(function (a, b) {
      var da = String(a.dateISO || '');
      var db = String(b.dateISO || '');
      if (da !== db) return da.localeCompare(db);
      if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
      return String(a.id).localeCompare(String(b.id));
    });
    base.history = history;

    // 5. bodyweightLogs
    var bodyweightLogs = [];
    for (var b = 0; b < bodyweightRecs.length; b++) {
      var bRec = bodyweightRecs[b];
      var bwObj = deepClone(bRec.data);
      bwObj.dateISO = bRec.record_id;
      bwObj.updatedAt = bRec.updated_at;
      if (typeof bwObj.weight === 'number' && Number.isFinite(bwObj.weight)) {
        bwObj.weight = fromKg(bwObj.weight, targetUnit);
      }
      bodyweightLogs.push(bwObj);
    }
    bodyweightLogs.sort(function (a, b) {
      return String(a.dateISO).localeCompare(String(b.dateISO));
    });
    base.bodyweightLogs = bodyweightLogs;

    // 6. nutritionLogs
    var nutritionLogs = {};
    for (var n = 0; n < nutritionRecs.length; n++) {
      var nRec = nutritionRecs[n];
      var dateISO = nRec.data && nRec.data.dateISO ? String(nRec.data.dateISO) : '';
      if (!dateISO) continue;
      var entryObj = deepClone(nRec.data);
      delete entryObj.dateISO;
      entryObj.id = nRec.record_id;
      entryObj.updatedAt = nRec.updated_at;
      if (!nutritionLogs[dateISO]) nutritionLogs[dateISO] = [];
      nutritionLogs[dateISO].push(entryObj);
    }
    var nDates = Object.keys(nutritionLogs);
    for (var nd = 0; nd < nDates.length; nd++) {
      nutritionLogs[nDates[nd]].sort(function (a, b) {
        if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
        return String(a.id).localeCompare(String(b.id));
      });
    }
    base.nutritionLogs = nutritionLogs;

    // 7. mealPresets (preserve order via data.order)
    var orderedPresets = sortOrderedRecords(presetRecs);
    var mealPresets = [];
    for (var m = 0; m < orderedPresets.length; m++) {
      var mRec = orderedPresets[m];
      var presetObj = deepClone(mRec.data);
      delete presetObj.order;
      presetObj.id = mRec.record_id;
      presetObj.updatedAt = mRec.updated_at;
      mealPresets.push(presetObj);
    }
    base.mealPresets = mealPresets;

    // 8. prs + prsUpdatedAt
    var prs = {};
    var prsUpdatedAt = {};
    for (var p = 0; p < prRecs.length; p++) {
      var pRec = prRecs[p];
      var val = pRec.data ? pRec.data.value : undefined;
      if (typeof val !== 'number' || !Number.isFinite(val)) continue;
      prs[pRec.record_id] = fromKg(val, targetUnit);
      prsUpdatedAt[pRec.record_id] = pRec.updated_at;
    }
    base.prs = prs;
    base.prsUpdatedAt = prsUpdatedAt;

    // 9. tombstones (sorted deterministically)
    tombstones.sort(function (a, b) {
      if (a.collection !== b.collection) return a.collection.localeCompare(b.collection);
      return a.id.localeCompare(b.id);
    });
    base.tombstones = tombstones;

    // If a fresh un-onboarded device pulled workout days from cloud, mark onboarded
    var hadLocalDays = baseState && Array.isArray(baseState.days) && baseState.days.length > 0;
    if (!base.onboarded && !hadLocalDays && days.length > 0) {
      base.onboarded = true;
    }

    return base;
  }

  // ==================== URL / REDIRECT HELPERS (NO URL API REQUIRED) ====================

  function decodeParam(str) {
    try {
      return decodeURIComponent(String(str).replace(/\+/g, ' '));
    } catch (e) {
      return String(str);
    }
  }

  function parseQueryPairs(str) {
    var pairs = [];
    var map = Object.create(null);
    if (!str) return { pairs: pairs, map: map };
    var cleaned = str.charAt(0) === '?' || str.charAt(0) === '#' ? str.slice(1) : str;
    if (!cleaned) return { pairs: pairs, map: map };
    var parts = cleaned.split('&');
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part) continue;
      var eq = part.indexOf('=');
      var rawKey = eq >= 0 ? part.slice(0, eq) : part;
      var rawVal = eq >= 0 ? part.slice(eq + 1) : '';
      var key = decodeParam(rawKey);
      var val = decodeParam(rawVal);
      pairs.push({ rawKey: rawKey, rawVal: rawVal, key: key, val: val, raw: part });
      map[key] = val;
    }
    return { pairs: pairs, map: map };
  }

  function getRedirectUrl() {
    var loc = getLocation();
    if (!loc) return '';
    if (loc.origin && loc.origin !== 'null' && typeof loc.pathname === 'string') {
      return loc.origin + loc.pathname;
    }
    if (typeof loc.href === 'string') {
      return loc.href.split('#')[0].split('?')[0];
    }
    return '';
  }

  function stripAuthParamsFromUrl() {
    var loc = getLocation();
    var hist = getHistory();
    if (!loc || !hist || typeof hist.replaceState !== 'function') return;

    var search = typeof loc.search === 'string' ? loc.search : '';
    var hash = typeof loc.hash === 'string' ? loc.hash : '';
    var href = typeof loc.href === 'string' ? loc.href : '';

    if (!search && !hash && href) {
      var hashIdx = href.indexOf('#');
      var beforeHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
      if (hashIdx >= 0) hash = href.slice(hashIdx);
      var qIdx = beforeHash.indexOf('?');
      if (qIdx >= 0) search = beforeHash.slice(qIdx);
    }

    var qParsed = parseQueryPairs(search);
    var keptQuery = [];
    var queryChanged = false;
    for (var i = 0; i < qParsed.pairs.length; i++) {
      if (AUTH_QUERY_KEYS[qParsed.pairs[i].key]) {
        queryChanged = true;
      } else {
        keptQuery.push(qParsed.pairs[i].raw);
      }
    }

    var hParsed = parseQueryPairs(hash);
    var hashHasAuth = false;
    for (var j = 0; j < hParsed.pairs.length; j++) {
      if (AUTH_HASH_KEYS[hParsed.pairs[j].key]) {
        hashHasAuth = true;
        break;
      }
    }

    if (!queryChanged && !hashHasAuth) return;

    var base = '';
    if (typeof loc.pathname === 'string' && loc.pathname) {
      base = (loc.origin && loc.origin !== 'null') ? (loc.origin + loc.pathname) : loc.pathname;
    } else if (href) {
      base = href.split('#')[0].split('?')[0];
    }

    var nextSearch = keptQuery.length > 0 ? '?' + keptQuery.join('&') : '';
    var nextHash = hashHasAuth ? '' : hash;
    try {
      hist.replaceState(null, '', base + nextSearch + nextHash);
    } catch (e) {
      // Ignore history API restrictions in opaque origins
    }
  }

  // ==================== SYNC METADATA PERSISTENCE ====================

  function readSyncMeta(userId) {
    var empty = { cursor: null, lastSyncedAt: null, knownServerUpdatedAt: Object.create(null) };
    if (!userId) return empty;
    var storage = getStorage();
    if (!storage) return empty;
    try {
      var raw = storage.getItem(SYNC_META_PREFIX + userId);
      if (!raw) return empty;
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return empty;
      var known = Object.create(null);
      if (parsed.knownServerUpdatedAt && typeof parsed.knownServerUpdatedAt === 'object') {
        var keys = Object.keys(parsed.knownServerUpdatedAt);
        for (var i = 0; i < keys.length; i++) {
          var v = parsed.knownServerUpdatedAt[keys[i]];
          if (v && typeof v === 'object') {
            known[keys[i]] = { t: toTimestamp(v.t), d: Boolean(v.d) };
          } else {
            known[keys[i]] = { t: toTimestamp(v), d: false };
          }
        }
      }
      return {
        cursor: typeof parsed.cursor === 'string' && parsed.cursor ? parsed.cursor : null,
        lastSyncedAt: typeof parsed.lastSyncedAt === 'number' && Number.isFinite(parsed.lastSyncedAt)
          ? parsed.lastSyncedAt
          : null,
        knownServerUpdatedAt: known
      };
    } catch (e) {
      return empty;
    }
  }

  function writeSyncMeta(userId, meta) {
    if (!userId || !meta) return;
    var storage = getStorage();
    if (!storage) return;
    try {
      storage.setItem(SYNC_META_PREFIX + userId, JSON.stringify({
        cursor: meta.cursor || null,
        lastSyncedAt: meta.lastSyncedAt || null,
        knownServerUpdatedAt: meta.knownServerUpdatedAt || {}
      }));
    } catch (e) {
      // Ignore storage quota errors
    }
  }

  function setSessionHint(active) {
    var storage = getStorage();
    if (!storage) return;
    try {
      if (active) {
        storage.setItem(SESSION_HINT_KEY, '1');
      } else {
        storage.removeItem(SESSION_HINT_KEY);
      }
    } catch (e) {
      // Ignore storage errors
    }
  }

  function isNewerServerTimestamp(candidate, current) {
    if (!candidate || typeof candidate !== 'string') return false;
    if (!current || typeof current !== 'string') return true;
    var cMs = Date.parse(candidate);
    var curMs = Date.parse(current);
    if (Number.isFinite(cMs) && Number.isFinite(curMs) && cMs !== curMs) {
      return cMs > curMs;
    }
    return candidate > current;
  }

  function isNetworkError(err) {
    if (isOffline()) return true;
    var msg = err && err.message ? String(err.message).toLowerCase() : String(err || '').toLowerCase();
    return (
      msg.indexOf('failed to fetch') >= 0 ||
      msg.indexOf('networkerror') >= 0 ||
      msg.indexOf('network request failed') >= 0 ||
      msg.indexOf('load failed') >= 0 ||
      msg.indexOf('offline') >= 0
    );
  }

  function normalizeUser(u) {
    if (!u || !u.id) return null;
    return {
      id: String(u.id),
      email: typeof u.email === 'string' ? u.email : ''
    };
  }

  // ==================== CLIENT SYNC ENGINE (window.ApexSync) ====================

  var supabase = null;
  var activeConfig = null;
  var initialized = false;
  var initPromise = null;
  var currentUser = null;
  var syncInFlight = false;
  var activeSyncPromise = null;
  var resyncRequested = false;
  var applyingRemoteState = false;
  var debounceTimer = null;
  var listenersBound = false;
  var authSubscription = null;
  var passwordRecoveryPending = false;
  var statusListeners = new Set();

  var currentStatus = {
    state: 'signed-out',
    user: null,
    lastSyncedAt: null,
    message: '',
    passwordRecovery: false
  };

  function cloneStatus(s) {
    return {
      state: s.state,
      user: s.user ? { id: s.user.id, email: s.user.email } : null,
      lastSyncedAt: s.lastSyncedAt,
      message: s.message,
      passwordRecovery: Boolean(s.passwordRecovery)
    };
  }

  function emitStatus(next) {
    currentStatus = {
      state: next.state || 'signed-out',
      user: next.user ? { id: next.user.id, email: next.user.email } : null,
      lastSyncedAt: next.lastSyncedAt !== undefined ? next.lastSyncedAt : currentStatus.lastSyncedAt,
      message: typeof next.message === 'string' ? next.message : '',
      passwordRecovery: next.passwordRecovery !== undefined ? Boolean(next.passwordRecovery) : Boolean(passwordRecoveryPending)
    };
    var snapshot = cloneStatus(currentStatus);
    statusListeners.forEach(function (cb) {
      try {
        cb(cloneStatus(snapshot));
      } catch (e) {
        // Never allow a UI listener to break sync
      }
    });
  }

  function getLastSyncedAt(userId) {
    var uid = userId || (currentUser ? currentUser.id : null);
    if (!uid) return null;
    return readSyncMeta(uid).lastSyncedAt;
  }

  function scheduleDebouncedPush() {
    if (applyingRemoteState) return;
    if (!currentUser || !supabase) return;
    if (syncInFlight) {
      resyncRequested = true;
      return;
    }
    safeClearTimeout(debounceTimer);
    debounceTimer = safeSetTimeout(function () {
      debounceTimer = null;
      if (currentUser && supabase) {
        syncNow();
      }
    }, PUSH_DEBOUNCE_MS);
  }

  function bindRuntimeListeners() {
    if (listenersBound) return;
    listenersBound = true;

    var app = getApexApp();
    if (app && typeof app.onLocalChange === 'function') {
      app.onLocalChange(function () {
        scheduleDebouncedPush();
      });
    }

    var root = getRoot();
    if (root && typeof root.addEventListener === 'function') {
      root.addEventListener('online', function () {
        if (currentUser && supabase) {
          syncNow();
        }
      });
      root.addEventListener('offline', function () {
        if (currentUser) {
          emitStatus({
            state: 'offline',
            user: currentUser,
            lastSyncedAt: getLastSyncedAt(currentUser.id),
            message: 'Offline — changes saved locally'
          });
        }
      });
    }

    var doc = getDocument();
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', function () {
        if (doc.visibilityState === 'visible' && currentUser && supabase) {
          syncNow();
        }
      });
    }
  }

  async function loadSupabaseClient(cfg) {
    var clientOptions = {
      auth: {
        flowType: 'implicit',
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: false
      }
    };

    if (cfg.supabaseClient) {
      return cfg.supabaseClient;
    }
    if (typeof cfg.createClient === 'function') {
      return cfg.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, clientOptions);
    }

    var root = getRoot();
    if (root && root.supabase && typeof root.supabase.createClient === 'function') {
      return root.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, clientOptions);
    }

    var mod = await import(SUPABASE_CDN_URL);
    var createClientFn = (mod && typeof mod.createClient === 'function')
      ? mod.createClient
      : (mod && mod.default && typeof mod.default.createClient === 'function' ? mod.default.createClient : null);
    if (!createClientFn) {
      throw new Error('Failed to load Supabase SDK');
    }
    return createClientFn(cfg.supabaseUrl, cfg.supabaseAnonKey, clientOptions);
  }

  async function handleAuthRedirect(client) {
    var loc = getLocation();
    if (!loc) return { errorMessage: '' };

    var search = typeof loc.search === 'string' ? loc.search : '';
    var hash = typeof loc.hash === 'string' ? loc.hash : '';
    var href = typeof loc.href === 'string' ? loc.href : '';

    if (!search && !hash && href) {
      var hIdx = href.indexOf('#');
      var beforeHash = hIdx >= 0 ? href.slice(0, hIdx) : href;
      if (hIdx >= 0) hash = href.slice(hIdx);
      var qIdx = beforeHash.indexOf('?');
      if (qIdx >= 0) search = beforeHash.slice(qIdx);
    }

    var qMap = parseQueryPairs(search).map;
    var hMap = parseQueryPairs(hash).map;

    var errMsg = qMap.error_description || hMap.error_description || qMap.error || hMap.error || '';
    if (errMsg) {
      stripAuthParamsFromUrl();
      return { errorMessage: errMsg };
    }

    // PKCE code exchange (?code=...)
    if (qMap.code) {
      try {
        if (client.auth && typeof client.auth.exchangeCodeForSession === 'function') {
          var exRes = await client.auth.exchangeCodeForSession(qMap.code);
          if (exRes && exRes.error) {
            stripAuthParamsFromUrl();
            var rawErr = exRes.error.message || 'Authentication failed';
            if (/code verifier/i.test(rawErr)) {
              return { errorMessage: 'This sign-in link expired or was opened in a different browser. Please request a fresh sign-in link.' };
            }
            return { errorMessage: rawErr };
          }
        }
      } catch (e) {
        stripAuthParamsFromUrl();
        var caughtErr = (e && e.message) ? e.message : 'Authentication failed';
        if (/code verifier/i.test(caughtErr)) {
          return { errorMessage: 'This sign-in link expired or was opened in a different browser. Please request a fresh sign-in link.' };
        }
        return { errorMessage: caughtErr };
      }
      stripAuthParamsFromUrl();
      return { errorMessage: '' };
    }

    // Token hash OTP verification (?token_hash=...&type=email|magiclink|recovery)
    if (qMap.token_hash) {
      try {
        if (client.auth && typeof client.auth.verifyOtp === 'function') {
          var verifyRes = await client.auth.verifyOtp({
            token_hash: qMap.token_hash,
            type: qMap.type || 'email'
          });
          if (verifyRes && verifyRes.error) {
            stripAuthParamsFromUrl();
            return { errorMessage: verifyRes.error.message || 'Authentication failed' };
          }
          if (qMap.type === 'recovery') {
            passwordRecoveryPending = true;
          }
        }
      } catch (e) {
        stripAuthParamsFromUrl();
        return { errorMessage: (e && e.message) ? e.message : 'Authentication failed' };
      }
      stripAuthParamsFromUrl();
      return { errorMessage: '' };
    }

    // Implicit hash redirect (#access_token=...&refresh_token=...)
    if (hMap.access_token && hMap.refresh_token) {
      try {
        if (client.auth && typeof client.auth.setSession === 'function') {
          var setRes = await client.auth.setSession({
            access_token: hMap.access_token,
            refresh_token: hMap.refresh_token
          });
          if (setRes && setRes.error) {
            stripAuthParamsFromUrl();
            return { errorMessage: setRes.error.message || 'Authentication failed' };
          }
          if (hMap.type === 'recovery' || qMap.type === 'recovery') {
            passwordRecoveryPending = true;
          }
        }
      } catch (e) {
        stripAuthParamsFromUrl();
        return { errorMessage: (e && e.message) ? e.message : 'Authentication failed' };
      }
      stripAuthParamsFromUrl();
      return { errorMessage: '' };
    }

    return { errorMessage: '' };
  }

  function normalizeSupabaseUrl(url) {
    if (typeof url !== 'string') return '';
    var trimmed = url.trim();
    if (!trimmed) return '';
    return trimmed
      .replace(/\/(rest|auth|storage|realtime)\/v1\/?$/i, '')
      .replace(/\/+$/, '');
  }

  function isSameInitConfig(nextCfg) {
    if (!initialized || !activeConfig) return false;
    if (!nextCfg) return true;
    if (nextCfg.supabaseClient && nextCfg.supabaseClient !== activeConfig.supabaseClient) return false;
    if (typeof nextCfg.createClient === 'function' && nextCfg.createClient !== activeConfig.createClient) return false;
    if (nextCfg.supabaseUrl && normalizeSupabaseUrl(nextCfg.supabaseUrl) !== activeConfig.supabaseUrl) return false;
    if (nextCfg.supabaseAnonKey && nextCfg.supabaseAnonKey.trim() !== activeConfig.supabaseAnonKey) return false;
    return true;
  }

  function init(config) {
    var rawCfg = config || getGlobalConfig() || {};
    var supabaseUrl = normalizeSupabaseUrl(rawCfg.supabaseUrl);
    var supabaseAnonKey = typeof rawCfg.supabaseAnonKey === 'string' ? rawCfg.supabaseAnonKey.trim() : '';

    if (!supabaseUrl || !supabaseAnonKey) {
      emitStatus({
        state: 'error',
        user: null,
        lastSyncedAt: null,
        message: 'Cloud sync not configured'
      });
      return Promise.resolve();
    }

    if (isSameInitConfig(rawCfg)) {
      return Promise.resolve();
    }

    if (initPromise && activeConfig && activeConfig.supabaseUrl === supabaseUrl && activeConfig.supabaseAnonKey === supabaseAnonKey && !rawCfg.createClient && !rawCfg.supabaseClient) {
      return initPromise;
    }

    // If re-initializing with a new injected client/config (e.g. test harness), clean up previous subscription
    if (authSubscription && typeof authSubscription.unsubscribe === 'function') {
      try { authSubscription.unsubscribe(); } catch (e) {}
      authSubscription = null;
    }
    safeClearTimeout(debounceTimer);
    debounceTimer = null;
    initialized = false;
    supabase = null;
    currentUser = null;
    passwordRecoveryPending = false;

    var normalizedCfg = {
      supabaseUrl: supabaseUrl,
      supabaseAnonKey: supabaseAnonKey,
      createClient: rawCfg.createClient,
      supabaseClient: rawCfg.supabaseClient
    };
    activeConfig = normalizedCfg;

    initPromise = (async function () {
      try {
        var client = await loadSupabaseClient(normalizedCfg);
        supabase = client;
        initialized = true;

        bindRuntimeListeners();

        var redirectResult = await handleAuthRedirect(client);

        var sessionRes = (client.auth && typeof client.auth.getSession === 'function')
          ? await client.auth.getSession()
          : { data: { session: null }, error: null };

        if (sessionRes && sessionRes.data && sessionRes.data.session && sessionRes.data.session.user) {
          currentUser = normalizeUser(sessionRes.data.session.user);
          setSessionHint(true);
        } else {
          currentUser = null;
          setSessionHint(false);
        }

        if (client.auth && typeof client.auth.onAuthStateChange === 'function') {
          var subRes = client.auth.onAuthStateChange(function (event, session) {
            if (session && session.user) {
              var prevId = currentUser ? currentUser.id : null;
              currentUser = normalizeUser(session.user);
              setSessionHint(true);
              if (event === 'PASSWORD_RECOVERY') {
                passwordRecoveryPending = true;
                emitStatus({
                  state: currentStatus.state === 'signed-out' ? 'synced' : currentStatus.state,
                  user: currentUser,
                  lastSyncedAt: getLastSyncedAt(),
                  message: '',
                  passwordRecovery: true
                });
              }
              if ((event === 'SIGNED_IN' || event === 'PASSWORD_RECOVERY') && prevId !== currentUser.id) {
                syncNow();
              }
            } else if (event === 'SIGNED_OUT') {
              safeClearTimeout(debounceTimer);
              debounceTimer = null;
              currentUser = null;
              passwordRecoveryPending = false;
              setSessionHint(false);
              emitStatus({
                state: 'signed-out',
                user: null,
                lastSyncedAt: null,
                message: '',
                passwordRecovery: false
              });
            }
          });
          if (subRes && subRes.data && subRes.data.subscription) {
            authSubscription = subRes.data.subscription;
          }
        }

        if (redirectResult.errorMessage) {
          emitStatus({
            state: 'error',
            user: currentUser,
            lastSyncedAt: getLastSyncedAt(),
            message: redirectResult.errorMessage
          });
          return;
        }

        if (currentUser) {
          await syncNow();
        } else {
          emitStatus({
            state: 'signed-out',
            user: null,
            lastSyncedAt: null,
            message: ''
          });
        }
      } catch (err) {
        initPromise = null;
        initialized = false;
        emitStatus({
          state: isNetworkError(err) ? 'offline' : 'error',
          user: currentUser,
          lastSyncedAt: getLastSyncedAt(),
          message: (err && err.message) ? err.message : 'Failed to initialize cloud sync'
        });
      }
    })();

    return initPromise;
  }

  async function ensureReadyForAuth() {
    if (!supabase) {
      await init(getGlobalConfig());
    }
    if (!supabase) {
      return { error: new Error('Cloud sync not configured') };
    }
    if (isOffline()) {
      emitStatus({
        state: 'offline',
        user: currentUser,
        lastSyncedAt: getLastSyncedAt(),
        message: 'Offline — sign in when connected'
      });
      return { error: new Error('Offline') };
    }
    return { error: null };
  }

  async function signInWithEmail(email) {
    var trimmed = typeof email === 'string' ? email.trim() : '';
    if (!trimmed || trimmed.indexOf('@') < 1) {
      var invalidErr = new Error('Please enter a valid email address');
      emitStatus({
        state: 'error',
        user: currentUser,
        lastSyncedAt: getLastSyncedAt(),
        message: invalidErr.message
      });
      return { data: null, error: invalidErr };
    }

    var ready = await ensureReadyForAuth();
    if (ready.error) return { data: null, error: ready.error };

    try {
      var res = await supabase.auth.signInWithOtp({
        email: trimmed,
        options: {
          emailRedirectTo: getRedirectUrl()
        }
      });
      if (res && res.error) {
        emitStatus({
          state: isNetworkError(res.error) ? 'offline' : 'error',
          user: currentUser,
          lastSyncedAt: getLastSyncedAt(),
          message: res.error.message || 'Failed to send sign-in link'
        });
        return { data: null, error: res.error };
      }
      if (!currentUser && currentStatus.state !== 'signed-out') {
        emitStatus({
          state: 'signed-out',
          user: null,
          lastSyncedAt: null,
          message: ''
        });
      }
      return { data: res ? res.data : null, error: null };
    } catch (err) {
      emitStatus({
        state: isNetworkError(err) ? 'offline' : 'error',
        user: currentUser,
        lastSyncedAt: getLastSyncedAt(),
        message: (err && err.message) ? err.message : 'Failed to send sign-in link'
      });
      return { data: null, error: err };
    }
  }

  function formatAuthError(err, fallback) {
    var raw = (err && err.message) ? String(err.message) : (typeof err === 'string' ? err : '');
    var lower = raw.toLowerCase();
    if (lower.indexOf('invalid login credentials') >= 0) {
      return 'Incorrect email or password. If you previously used a magic link, tap "Forgot / Set Password" to set one.';
    }
    if (lower.indexOf('email not confirmed') >= 0) {
      return 'Please confirm your email first — check your inbox for the confirmation link, then sign in.';
    }
    if (lower.indexOf('user already registered') >= 0 || lower.indexOf('already been registered') >= 0) {
      return 'An account with this email already exists. Switch to Sign In or tap "Forgot / Set Password".';
    }
    if (lower.indexOf('password should be at least') >= 0 || lower.indexOf('at least 6 characters') >= 0) {
      return 'Password must be at least 6 characters.';
    }
    return raw || fallback || 'Authentication failed';
  }

  async function signInWithPassword(email, password) {
    var trimmed = typeof email === 'string' ? email.trim() : '';
    var pwd = typeof password === 'string' ? password : '';
    if (!trimmed || trimmed.indexOf('@') < 1) {
      var invalidEmailErr = new Error('Please enter a valid email address');
      emitStatus({
        state: 'error',
        user: currentUser,
        lastSyncedAt: getLastSyncedAt(),
        message: invalidEmailErr.message
      });
      return { data: null, error: invalidEmailErr };
    }
    if (!pwd) {
      var missingPwdErr = new Error('Please enter your password');
      emitStatus({
        state: 'error',
        user: currentUser,
        lastSyncedAt: getLastSyncedAt(),
        message: missingPwdErr.message
      });
      return { data: null, error: missingPwdErr };
    }

    var ready = await ensureReadyForAuth();
    if (ready.error) return { data: null, error: ready.error };

    try {
      var res = await supabase.auth.signInWithPassword({
        email: trimmed,
        password: pwd
      });
      if (res && res.error) {
        var errMsg = formatAuthError(res.error, 'Could not sign in');
        emitStatus({
          state: isNetworkError(res.error) ? 'offline' : 'error',
          user: currentUser,
          lastSyncedAt: getLastSyncedAt(),
          message: errMsg
        });
        return { data: null, error: new Error(errMsg) };
      }

      var signedUser = (res && res.data && res.data.session && res.data.session.user)
        ? res.data.session.user
        : (res && res.data && res.data.user ? res.data.user : null);

      if (signedUser) {
        passwordRecoveryPending = false;
        currentUser = normalizeUser(signedUser);
        setSessionHint(true);
        await syncNow();
      } else if (!currentUser && currentStatus.state !== 'signed-out') {
        emitStatus({
          state: 'signed-out',
          user: null,
          lastSyncedAt: null,
          message: ''
        });
      }

      return { data: res ? res.data : null, error: null };
    } catch (err) {
      var caughtMsg = formatAuthError(err, 'Could not sign in');
      emitStatus({
        state: isNetworkError(err) ? 'offline' : 'error',
        user: currentUser,
        lastSyncedAt: getLastSyncedAt(),
        message: caughtMsg
      });
      return { data: null, error: new Error(caughtMsg) };
    }
  }

  async function signUpWithPassword(email, password) {
    var trimmed = typeof email === 'string' ? email.trim() : '';
    var pwd = typeof password === 'string' ? password : '';
    if (!trimmed || trimmed.indexOf('@') < 1) {
      var invalidEmailErr = new Error('Please enter a valid email address');
      emitStatus({
        state: 'error',
        user: currentUser,
        lastSyncedAt: getLastSyncedAt(),
        message: invalidEmailErr.message
      });
      return { data: null, error: invalidEmailErr };
    }
    if (pwd.length < 6) {
      var shortPwdErr = new Error('Password must be at least 6 characters.');
      emitStatus({
        state: 'error',
        user: currentUser,
        lastSyncedAt: getLastSyncedAt(),
        message: shortPwdErr.message
      });
      return { data: null, error: shortPwdErr };
    }

    var ready = await ensureReadyForAuth();
    if (ready.error) return { data: null, error: ready.error };

    try {
      var res = await supabase.auth.signUp({
        email: trimmed,
        password: pwd,
        options: {
          emailRedirectTo: getRedirectUrl()
        }
      });
      if (res && res.error) {
        var errMsg = formatAuthError(res.error, 'Could not create account');
        emitStatus({
          state: isNetworkError(res.error) ? 'offline' : 'error',
          user: currentUser,
          lastSyncedAt: getLastSyncedAt(),
          message: errMsg
        });
        return { data: null, error: new Error(errMsg) };
      }

      var data = res ? res.data : null;
      var session = data && data.session ? data.session : null;
      var userObj = (session && session.user) ? session.user : (data && data.user ? data.user : null);

      // Supabase returns an obfuscated user with empty identities[] when the email already exists and email confirmation is enabled
      var alreadyExists = Boolean(
        !session &&
        userObj &&
        Array.isArray(userObj.identities) &&
        userObj.identities.length === 0
      );

      if (session && userObj) {
        passwordRecoveryPending = false;
        currentUser = normalizeUser(userObj);
        setSessionHint(true);
        await syncNow();
        return { data: data, error: null, needsEmailConfirmation: false, alreadyExists: false };
      }

      if (!currentUser && currentStatus.state !== 'signed-out') {
        emitStatus({
          state: 'signed-out',
          user: null,
          lastSyncedAt: null,
          message: ''
        });
      }

      return {
        data: data,
        error: null,
        needsEmailConfirmation: !alreadyExists,
        alreadyExists: alreadyExists
      };
    } catch (err) {
      var caughtMsg = formatAuthError(err, 'Could not create account');
      emitStatus({
        state: isNetworkError(err) ? 'offline' : 'error',
        user: currentUser,
        lastSyncedAt: getLastSyncedAt(),
        message: caughtMsg
      });
      return { data: null, error: new Error(caughtMsg) };
    }
  }

  async function resetPassword(email) {
    var trimmed = typeof email === 'string' ? email.trim() : '';
    if (!trimmed || trimmed.indexOf('@') < 1) {
      var invalidEmailErr = new Error('Enter your email address first to send a password reset link');
      emitStatus({
        state: 'error',
        user: currentUser,
        lastSyncedAt: getLastSyncedAt(),
        message: invalidEmailErr.message
      });
      return { data: null, error: invalidEmailErr };
    }

    var ready = await ensureReadyForAuth();
    if (ready.error) return { data: null, error: ready.error };

    try {
      var res = await supabase.auth.resetPasswordForEmail(trimmed, {
        redirectTo: getRedirectUrl()
      });
      if (res && res.error) {
        var errMsg = formatAuthError(res.error, 'Could not send password reset email');
        emitStatus({
          state: isNetworkError(res.error) ? 'offline' : 'error',
          user: currentUser,
          lastSyncedAt: getLastSyncedAt(),
          message: errMsg
        });
        return { data: null, error: new Error(errMsg) };
      }
      if (!currentUser && currentStatus.state !== 'signed-out') {
        emitStatus({
          state: 'signed-out',
          user: null,
          lastSyncedAt: null,
          message: ''
        });
      }
      return { data: res ? res.data : null, error: null };
    } catch (err) {
      var caughtMsg = formatAuthError(err, 'Could not send password reset email');
      emitStatus({
        state: isNetworkError(err) ? 'offline' : 'error',
        user: currentUser,
        lastSyncedAt: getLastSyncedAt(),
        message: caughtMsg
      });
      return { data: null, error: new Error(caughtMsg) };
    }
  }

  async function updatePassword(newPassword) {
    var pwd = typeof newPassword === 'string' ? newPassword : '';
    if (pwd.length < 6) {
      return { data: null, error: new Error('Password must be at least 6 characters.') };
    }

    var ready = await ensureReadyForAuth();
    if (ready.error) return { data: null, error: ready.error };

    try {
      var res = await supabase.auth.updateUser({ password: pwd });
      if (res && res.error) {
        var errMsg = formatAuthError(res.error, 'Could not update password');
        return { data: null, error: new Error(errMsg) };
      }
      passwordRecoveryPending = false;
      emitStatus({
        state: currentStatus.state === 'error' ? 'synced' : currentStatus.state,
        user: currentUser,
        lastSyncedAt: getLastSyncedAt(),
        message: '',
        passwordRecovery: false
      });
      return { data: res ? res.data : null, error: null };
    } catch (err) {
      return { data: null, error: new Error(formatAuthError(err, 'Could not update password')) };
    }
  }

  async function signInWithProvider(provider) {
    var ready = await ensureReadyForAuth();
    if (ready.error) return { data: null, error: ready.error };

    try {
      var res = await supabase.auth.signInWithOAuth({
        provider: provider,
        options: {
          redirectTo: getRedirectUrl()
        }
      });
      if (res && res.error) {
        emitStatus({
          state: isNetworkError(res.error) ? 'offline' : 'error',
          user: currentUser,
          lastSyncedAt: getLastSyncedAt(),
          message: res.error.message || 'Sign-in failed'
        });
        return { data: null, error: res.error };
      }
      if (!currentUser && currentStatus.state !== 'signed-out') {
        emitStatus({
          state: 'signed-out',
          user: null,
          lastSyncedAt: null,
          message: ''
        });
      }
      return { data: res ? res.data : null, error: null };
    } catch (err) {
      emitStatus({
        state: isNetworkError(err) ? 'offline' : 'error',
        user: currentUser,
        lastSyncedAt: getLastSyncedAt(),
        message: (err && err.message) ? err.message : 'Sign-in failed'
      });
      return { data: null, error: err };
    }
  }

  function signInWithGoogle() {
    return signInWithProvider('google');
  }

  function signInWithApple() {
    return signInWithProvider('apple');
  }

  async function signOut() {
    safeClearTimeout(debounceTimer);
    debounceTimer = null;
    resyncRequested = false;
    passwordRecoveryPending = false;
    setSessionHint(false);

    if (supabase && supabase.auth && typeof supabase.auth.signOut === 'function') {
      try {
        await supabase.auth.signOut();
      } catch (e) {
        // Still sign out locally even if offline
      }
    }

    currentUser = null;
    emitStatus({
      state: 'signed-out',
      user: null,
      lastSyncedAt: null,
      message: '',
      passwordRecovery: false
    });
    return { error: null };
  }

  async function runSync() {
    safeClearTimeout(debounceTimer);
    debounceTimer = null;

    if (!supabase || !currentUser) {
      return { pulled: 0, pushed: 0 };
    }

    var user = { id: currentUser.id, email: currentUser.email };
    var meta = readSyncMeta(user.id);

    if (isOffline()) {
      emitStatus({
        state: 'offline',
        user: user,
        lastSyncedAt: meta.lastSyncedAt,
        message: 'Offline — changes saved locally'
      });
      return { pulled: 0, pushed: 0 };
    }

    emitStatus({
      state: 'syncing',
      user: user,
      lastSyncedAt: meta.lastSyncedAt,
      message: 'Syncing...'
    });

    var pulledCount = 0;
    var pushedCount = 0;

    try {
      // 1. Pull rows for this user changed since cursor (server_updated_at)
      var query = supabase
        .from('apex_records')
        .select('collection, record_id, data, updated_at, deleted, server_updated_at')
        .eq('user_id', user.id);

      if (meta.cursor && typeof query.gt === 'function') {
        query = query.gt('server_updated_at', meta.cursor);
      }
      if (typeof query.order === 'function') {
        query = query.order('server_updated_at', { ascending: true });
      }

      var pullRes = await query;
      if (pullRes && pullRes.error) {
        throw pullRes.error;
      }

      var remoteRows = (pullRes && Array.isArray(pullRes.data)) ? pullRes.data : [];
      pulledCount = remoteRows.length;

      var maxServerTs = meta.cursor;
      for (var r = 0; r < remoteRows.length; r++) {
        var row = remoteRows[r];
        if (!row || !row.collection || row.record_id === undefined || row.record_id === null) continue;
        var rKey = recordKey(row.collection, row.record_id);
        var rTs = toTimestamp(row.updated_at);
        var rDel = Boolean(row.deleted);
        var prevKnown = meta.knownServerUpdatedAt[rKey];
        if (!prevKnown || rTs >= prevKnown.t) {
          meta.knownServerUpdatedAt[rKey] = { t: rTs, d: rDel };
        }
        if (row.server_updated_at && isNewerServerTimestamp(row.server_updated_at, maxServerTs)) {
          maxServerTs = row.server_updated_at;
        }
      }

      // 2. Read local state & merge with pulled remote records
      var app = getApexApp();
      var localState = (app && typeof app.getState === 'function') ? app.getState() : null;
      var localRecords = localState ? stateToRecords(localState) : [];
      var mergedRecords = mergeRecords(localRecords, remoteRows);

      // 3. Apply merged state locally when remote rows arrived
      if (pulledCount > 0 && localState && app && typeof app.replaceState === 'function') {
        var mergedState = recordsToState(localState, mergedRecords);
        applyingRemoteState = true;
        try {
          app.replaceState(mergedState);
        } finally {
          applyingRemoteState = false;
        }
      }

      // Advance cursor once pulled rows have been safely merged/applied
      if (maxServerTs) {
        meta.cursor = maxServerTs;
      }

      // 4. Determine records to push (only those newer than what server already has)
      var toPush = [];
      for (var m = 0; m < mergedRecords.length; m++) {
        var rec = mergedRecords[m];
        var mKey = recordKey(rec.collection, rec.record_id);
        var serverKnown = meta.knownServerUpdatedAt[mKey];
        if (
          !serverKnown ||
          rec.updated_at > serverKnown.t ||
          (rec.updated_at === serverKnown.t && rec.deleted && !serverKnown.d)
        ) {
          toPush.push(rec);
        }
      }

      // 5. Upsert changed records in batches
      for (var offset = 0; offset < toPush.length; offset += UPSERT_BATCH_SIZE) {
        var slice = toPush.slice(offset, offset + UPSERT_BATCH_SIZE);
        var payload = new Array(slice.length);
        for (var p = 0; p < slice.length; p++) {
          payload[p] = {
            user_id: user.id,
            collection: slice[p].collection,
            record_id: slice[p].record_id,
            data: slice[p].data,
            updated_at: slice[p].updated_at,
            deleted: Boolean(slice[p].deleted)
          };
        }

        var upsertRes = await supabase
          .from('apex_records')
          .upsert(payload, { onConflict: 'user_id,collection,record_id' });

        if (upsertRes && upsertRes.error) {
          throw upsertRes.error;
        }

        for (var s = 0; s < slice.length; s++) {
          var sKey = recordKey(slice[s].collection, slice[s].record_id);
          meta.knownServerUpdatedAt[sKey] = { t: slice[s].updated_at, d: Boolean(slice[s].deleted) };
        }
        pushedCount += slice.length;
        writeSyncMeta(user.id, meta);
      }

      meta.lastSyncedAt = Date.now();
      writeSyncMeta(user.id, meta);

      emitStatus({
        state: 'synced',
        user: user,
        lastSyncedAt: meta.lastSyncedAt,
        message: ''
      });

      return { pulled: pulledCount, pushed: pushedCount };
    } catch (err) {
      writeSyncMeta(user.id, meta);
      var offlineErr = isNetworkError(err);
      emitStatus({
        state: offlineErr ? 'offline' : 'error',
        user: user,
        lastSyncedAt: meta.lastSyncedAt,
        message: offlineErr
          ? 'Offline — changes saved locally'
          : ((err && err.message) ? err.message : 'Sync failed')
      });
      return { pulled: pulledCount, pushed: pushedCount };
    }
  }

  function syncNow() {
    if (syncInFlight) {
      return activeSyncPromise || Promise.resolve({ pulled: 0, pushed: 0 });
    }
    syncInFlight = true;
    activeSyncPromise = runSync().finally(function () {
      syncInFlight = false;
      activeSyncPromise = null;
      if (resyncRequested && currentUser && supabase && !isOffline()) {
        resyncRequested = false;
        scheduleDebouncedPush();
      }
    });
    return activeSyncPromise;
  }

  function getUser() {
    return currentUser ? { id: currentUser.id, email: currentUser.email } : null;
  }

  function onStatus(cb) {
    if (typeof cb !== 'function') {
      return function () {};
    }
    statusListeners.add(cb);
    try {
      cb(cloneStatus(currentStatus));
    } catch (e) {
      // Ignore listener error
    }
    return function () {
      statusListeners.delete(cb);
    };
  }

  // ==================== EXPORTS ====================

  var root = getRoot();

  root.ApexSyncMerge = {
    stateToRecords: stateToRecords,
    mergeRecords: mergeRecords,
    recordsToState: recordsToState
  };

  root.ApexSync = {
    init: init,
    signInWithEmail: signInWithEmail,
    signInWithPassword: signInWithPassword,
    signUpWithPassword: signUpWithPassword,
    resetPassword: resetPassword,
    updatePassword: updatePassword,
    signInWithGoogle: signInWithGoogle,
    signInWithApple: signInWithApple,
    signOut: signOut,
    syncNow: syncNow,
    getUser: getUser,
    onStatus: onStatus
  };
})(typeof window !== 'undefined' ? window : globalThis);
