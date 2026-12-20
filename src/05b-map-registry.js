/* ============================================================================
 * 05b-map-registry.js —— 地图注册表（第 166 轮）
 * 目标：让旧地图行为完全不变的前提下，为 Blender 海湾地图等新地图预留统一接入点。
 * 注意：本文件只登记参数，不负责加载模型、建造世界或改动原有 Game/World 逻辑。
 * 新地图 enabled 为 false 时，不会出现在地图选择列表，也不会成为默认地图。
 * ========================================================================== */
(function (AC) {
  'use strict';

  var MAPS = {
    islands: {
      id: 'islands', name: '经典群岛', theater: 'islands', order: 10, enabled: true,
      thumbnail: 'assets/img/mode-air.jpg',
      world: { softBoundary: 8200, aiArenaRadius: 5200 },
      spawns: null, supplyRadius: 0, supplyZones: [], deployMap: null,
      ciws: [], assets: null
    },
    coast_hd: {
      id: 'coast_hd', name: '海岸线', theater: 'coast_hd', order: 15, enabled: true,
      thumbnail: 'assets/img/mp-coast-hd-v3.jpg',
      world: { softBoundary: 8200, aiArenaRadius: 5200 },
      spawns: {
        A: { x: -2300, y: 1300, z: -6000 },
        B: { x: 2200, y: 1000, z: 5000 }
      },
      supplyRadius: 3600,
      supplyZones: [{ x: -2300, z: -6000 }, { x: 2200, z: 5000 }],
      deployMap: {
        zMin: -11000, zMax: 11000, xMin: -7500, xMax: 7500,
        loadingImage: 'assets/img/mp-coast-hd-loading-v3.jpg',
        topImage: '', layout: 'coast'
      },
      ciws: [
        { team: 'A', x: -3000, z: -6300, yFromGround: 16 },
        { team: 'A', x: -1600, z: -6300, yFromGround: 16 },
        { team: 'B', x: 2200, z: 5000, y: 34 },
        { team: 'B', x: 1020, z: 5280, y: 27 }
      ],
      assets: {
        bundle: {
          manifest: 'assets/models/coast_hd/manifest_v3.js',
          model: 'assets/models/coast_hd/coast_world_lod_v3.packed.js',
          heightmap: 'assets/models/coast_hd/heightmap_16bit_v3.js'
        },
        manifest: 'assets/models/coast_hd/manifest_v3.json',
        loaderScript: 'lib/GLTFLoader.js'
      }
    },
    coast: {
      id: 'coast', name: '海岸线（旧版）', theater: 'coast', order: 30, enabled: true,
      thumbnail: 'assets/img/mp-coast.jpg',
      world: { softBoundary: 8200, aiArenaRadius: 5200 },
      spawns: {
        A: { x: -2300, y: 1300, z: -6000 },
        B: { x: 2200, y: 1000, z: 5000 }
      },
      supplyRadius: 3600,
      supplyZones: [{ x: -2300, z: -6000 }, { x: 2200, z: 5000 }],
      deployMap: {
        zMin: -11000, zMax: 11000, xMin: -7500, xMax: 7500,
        loadingImage: 'assets/img/mp-coast-deploy.jpg',
        topImage: '', layout: 'coast'
      },
      ciws: [
        { team: 'A', x: -3000, z: -6300, yFromGround: 16 },
        { team: 'A', x: -1600, z: -6300, yFromGround: 16 },
        { team: 'B', x: 2200, z: 5000, y: 34 },
        { team: 'B', x: 1020, z: 5280, y: 27 }
      ],
      assets: null
    },
    sea: {
      id: 'sea', name: '航母舰群', theater: 'sea', order: 30, enabled: true,
      thumbnail: 'assets/img/mode-sea.jpg',
      world: { softBoundary: 16000, aiArenaRadius: 5200 },
      spawns: null, supplyRadius: 0, supplyZones: [], deployMap: null,
      ciws: [], assets: null
    },
    bay: {
      id: 'bay', name: '新月湾', theater: 'bay', order: 0, enabled: true,
      thumbnail: 'assets/img/bay.jpg',
      world: { softBoundary: 11800, aiArenaRadius: 11000, boundaryPush: 11000 },
      spawns: {
        A: { x: -5150, y: 1300, z: -5200 },
        B: { x: 6400, y: 1000, z: 2300 }
      },
      supplyRadius: 3600,
      supplyZones: [{ x: -5150, z: -5200 }, { x: 6400, z: 2300 }],
      deployMap: {
        zMin: -15000, zMax: 15000, xMin: -12000, xMax: 12000,
        orientation: 'north-up', imageExtent: 15025,
        loadingImage: 'assets/img/bay-loading.jpg',
        topImage: 'assets/img/bay-top.jpg', layout: 'image'
      },
      ciws: [
        { team: 'A', x: -5955.207, z: -5132.603, y: 346.791, type: 'ciws_type_a' },
        { team: 'A', x: -4947.418, z: -6015.758, y: 346.791, type: 'ciws_type_b' },
        { team: 'B', x: 5750, z: 1700, y: 19.32, type: 'ciws_type_b' },
        { team: 'B', x: 7100, z: 1550, y: 19.32, type: 'ciws_type_a' }
      ],
      assets: {
        bundle: {
          manifest: 'assets/models/bay/manifest.js',
          model: 'assets/models/bay/bay_world_lod.packed.js',
          heightmap: 'assets/models/bay/heightmap_16bit.js'
        },
        packedModel: 'assets/models/bay/bay_world_lod.packed.json',
        model: 'assets/models/bay/bay_world.glb',
        lodModel: 'assets/models/bay/bay_world_lod.glb',
        heightmap: 'assets/models/bay/heightmap_16bit.json',
        manifest: 'assets/models/bay/manifest.json',
        loaderScript: 'lib/GLTFLoader.js'
      }
    }
  };

  var ALIASES = { air: 'islands', 'classic': 'islands', 'carrier': 'sea', harbor: 'bay' };

  function resolveId(id) { id = String(id || ''); return MAPS[id] ? id : (ALIASES[id] && MAPS[ALIASES[id]] ? ALIASES[id] : ''); }
  function get(id) { var k = resolveId(id); return k ? MAPS[k] : null; }
  function list(includeDisabled) {
    var out = [];
    for (var k in MAPS) if (Object.prototype.hasOwnProperty.call(MAPS, k) && (includeDisabled || MAPS[k].enabled)) out.push(MAPS[k]);
    out.sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
    return out;
  }
  function defaultId() { return 'coast'; }
  function enabled(id) { var d = get(id); return !!(d && d.enabled); }
  function resolveRoomMap(id) { return enabled(id) ? resolveId(id) : defaultId(); }
  function listByTheater(theater, includeDisabled) { return list(includeDisabled).filter(function (m) { return m.theater === theater; }); }

  AC.MapRegistry = {
    maps: MAPS, get: get, list: list, defaultId: defaultId, enabled: enabled,
    resolveId: resolveId, resolveRoomMap: resolveRoomMap, listByTheater: listByTheater
  };
})(window.AC = window.AC || {});
