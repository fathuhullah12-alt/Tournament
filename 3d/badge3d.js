// NPRC committee badge in real 3D (three.js r147). Loaded only when a badge is opened.
(function () {
  var R, S, C, G, loader, metal, cv, raf = 0, last = 0, rot = 0, vel = 0, target = null, drag = null, tilt = 0, logo = null, D = 10, BT = 3, token = 0;
  function init(canvas) {
    cv = canvas;
    R = new THREE.WebGLRenderer({ canvas: cv, antialias: true, alpha: true });
    R.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2)); R.outputEncoding = THREE.sRGBEncoding; R.toneMapping = THREE.ACESFilmicToneMapping; R.toneMappingExposure = 1.05;
    S = new THREE.Scene(); var pm = new THREE.PMREMGenerator(R); S.environment = pm.fromScene(new THREE.RoomEnvironment(), 0.03).texture;
    C = new THREE.PerspectiveCamera(30, 1, 1, 2000); C.position.set(0, 0, 520);
    var L = new THREE.DirectionalLight(0xffffff, 1.6); L.position.set(-200, 300, 400); S.add(L); S.add(new THREE.AmbientLight(0xffffff, .25));
    G = new THREE.Group(); S.add(G); loader = new THREE.SVGLoader();
    metal = new THREE.MeshStandardMaterial({ color: 0xdfe3e8, metalness: 1, roughness: .16 });
    cv.addEventListener('pointerdown', function (e) { drag = { x: e.clientX, y: e.clientY, r: rot, lx: e.clientX, lt: performance.now(), moved: false, ty: 0 }; vel = 0; target = null; try { cv.setPointerCapture(e.pointerId); } catch (er) {} });
    cv.addEventListener('pointermove', function (e) {
      if (!drag) return; var dx = e.clientX - drag.x; if (Math.abs(dx) > 5) drag.moved = true;
      rot = drag.r + dx * .012; drag.ty = Math.max(-.3, Math.min(.3, (e.clientY - drag.y) * .004));
      var n = performance.now(); if (n - drag.lt > 0) { vel = (e.clientX - drag.lx) * .012 / ((n - drag.lt) / 1000); drag.lx = e.clientX; drag.lt = n; }
    });
    function up() { if (!drag) return; if (!drag.moved) { vel = 0; target = Math.round(rot / Math.PI) * Math.PI + Math.PI; } else if (performance.now() - drag.lt > 80) vel = 0; drag = null; }
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up); cv.addEventListener('lostpointercapture', up);
    window.addEventListener('resize', size);
  }
  function shapes(svg) { var d = loader.parse(svg), out = []; d.paths.forEach(function (p) { out = out.concat(THREE.SVGLoader.createShapes(p)); }); return out; }
  function tex(svg) {
    return new Promise(function (res, rej) {
      var im = new Image();
      im.onload = function () { var c = document.createElement('canvas'); c.width = 1024; c.height = 1075; c.getContext('2d').drawImage(im, 0, 0, 1024, 1075); var t = new THREE.CanvasTexture(c); t.encoding = THREE.sRGBEncoding; t.anisotropy = 8; res(t); };
      im.onerror = rej; im.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
  }
  function plane(sh, z, back) {
    var geo = new THREE.ShapeGeometry(sh, 48), p = geo.attributes.position, uv = geo.attributes.uv;
    for (var k = 0; k < p.count; k++) uv.setXY(k, (p.getX(k) + 100) / 200, (p.getY(k) + 105) / 210);
    geo.translate(0, 0, z); if (back) geo.rotateY(Math.PI); return geo;
  }
  function getLogo(url) {
    if (logo) return Promise.resolve(logo);
    return fetch(url).then(function (r) { return r.blob(); }).then(function (b) { return new Promise(function (res) { var f = new FileReader(); f.onload = function () { logo = f.result; res(logo); }; f.readAsDataURL(b); }); }).catch(function () { return ''; });
  }
  function clear() { while (G.children.length) { var m = G.children.pop(); m.geometry.dispose(); if (m.material !== metal) { if (m.material.map) m.material.map.dispose(); m.material.dispose(); } } }
  function size() { if (!cv) return; var w = cv.clientWidth, h = cv.clientHeight; if (!w || !h) return; R.setSize(w, h, false); C.aspect = w / h; C.updateProjectionMatrix(); }
  function loop(t) {
    raf = requestAnimationFrame(loop); var dt = Math.min(.05, (t - last) / 1000 || .016); last = t;
    if (!drag) { if (Math.abs(vel) > .4) { rot += vel * dt; vel *= Math.pow(.04, dt); } else { if (target === null) target = Math.round(rot / Math.PI) * Math.PI; vel = 0; rot += (target - rot) * Math.min(1, dt * 6); } }
    tilt += ((drag ? drag.ty : 0) - tilt) * Math.min(1, dt * 6);
    G.rotation.y = rot; G.rotation.x = tilt + Math.sin(t / 1400) * .04; R.render(S, C);
  }
  // b = { out, in, face, back } SVG strings; back may contain LOGO as a placeholder for the crest
  window.NPRC3D = {
    show: function (canvas, b, logoUrl) {
      var my = ++token;
      if (!R) init(canvas);
      return getLogo(logoUrl).then(function (lg) {
        if (my !== token) return false;
        var out = shapes(b.out), inn = shapes(b.in);
        return Promise.all([tex(b.face), tex(b.back.replace('LOGO', lg || ''))]).then(function (t) {
          if (my !== token) { t[0].dispose(); t[1].dispose(); return false; }
          clear();
          var body = new THREE.ExtrudeGeometry(out, { depth: D, bevelEnabled: true, bevelThickness: BT, bevelSize: 2.8, bevelSegments: 10, curveSegments: 64 }); body.translate(0, 0, -D / 2);
          G.add(new THREE.Mesh(body, metal));
          var fm = new THREE.MeshPhysicalMaterial({ map: t[0], metalness: .35, roughness: .22, clearcoat: 1, clearcoatRoughness: .04 });
          var bm = new THREE.MeshStandardMaterial({ map: t[1], metalness: .85, roughness: .28 });
          G.add(new THREE.Mesh(plane(inn, D / 2 + BT + .15), fm)); G.add(new THREE.Mesh(plane(inn, D / 2 + BT + .15, true), bm));
          size(); rot = -Math.PI * 2; vel = 0; target = 0; cancelAnimationFrame(raf); last = 0; raf = requestAnimationFrame(loop);
          return true;
        });
      });
    },
    stop: function () { token++; cancelAnimationFrame(raf); raf = 0; if (G) clear(); }
  };
})();
