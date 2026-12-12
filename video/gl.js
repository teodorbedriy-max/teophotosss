// WebGL2 renderer: geometry (crop, zoom, stabilization) + colour adjustments in one pass.

const VS = `#version 300 es
in vec2 p; out vec2 vUv;
void main(){ vUv = vec2(p.x*0.5+0.5, 0.5-p.y*0.5); gl_Position = vec4(p,0.,1.); }`;

const FS = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D t;
uniform float uAsp;      // source width/height
uniform vec2 uCC, uCS;   // crop centre & size in frame units (height = 1)
uniform float uZoom, uAng; uniform vec2 uOff;
uniform vec2 uTex;       // 1/source size
uniform float uExp, uCon, uHi, uSh, uTemp, uTint, uSat, uVib, uSharp, uBlack, uFade, uHal, uHalR, uHalT;
uniform bool uColor;

float luma(vec3 c){ return dot(c, vec3(0.2126,0.7152,0.0722)); }
vec3 toLin(vec3 c){ return pow(max(c,0.), vec3(2.2)); }
vec3 toGam(vec3 c){ return pow(max(c,0.), vec3(1./2.2)); }

void main(){
  vec2 q = (uCC + (vUv-0.5)*uCS) / uZoom;
  float c = cos(uAng), s = sin(uAng);
  vec2 pp = vec2(c*q.x - s*q.y, s*q.x + c*q.y) + uOff;
  vec2 uv = vec2(pp.x/uAsp + 0.5, pp.y + 0.5);
  vec3 col = textureLod(t, uv, 0.).rgb;
  if (!uColor) { o = vec4(col,1.); return; }
  // halation: blurred highlights (from the mip chain) bleed back as a warm red-orange glow
  vec3 halo = vec3(0.);
  if (uHal > 0.) {
    float rpx = uHalR / uTex.y; // radius in source pixels
    float lod = max(log2(rpx) - 1.5, 0.);
    vec3 g = vec3(0.);
    for (int i = 0; i < 12; i++) {
      float a = float(i) * 0.5236;
      float rr = (i % 2 == 0) ? 1.0 : 0.55;
      g += textureLod(t, uv + vec2(cos(a), sin(a)) * uHalR * rr * vec2(uTex.x / uTex.y, 1.), lod).rgb;
    }
    g = g / 12. * 0.6 + textureLod(t, uv, lod + 1.).rgb * 0.4;
    vec3 hl = max(g - uHalT, 0.) / (1. - uHalT);
    float h = dot(hl, vec3(0.5, 0.35, 0.15));
    halo = h * vec3(1.0, 0.3, 0.08) * uHal * 4.0;
  }
  if (uSharp > 0.) {
    vec3 b = textureLod(t, uv+vec2(uTex.x,0.), 0.).rgb + textureLod(t, uv-vec2(uTex.x,0.), 0.).rgb
           + textureLod(t, uv+vec2(0.,uTex.y), 0.).rgb + textureLod(t, uv-vec2(0.,uTex.y), 0.).rgb;
    col += (col - b*0.25) * uSharp * 1.5;
  }
  // white balance + exposure in linear light
  vec3 lin = toLin(col) + toLin(min(halo, 1.)) ;
  lin *= vec3(1. + uTemp*0.25, 1. - uTint*0.2, 1. - uTemp*0.25) * exp2(uExp);
  col = toGam(lin);
  // shadows / highlights / blacks on luminance (keeps hue)
  float L = luma(col);
  float sw = 1. - smoothstep(0., 0.55, L);
  float hw = smoothstep(0.45, 1., L);
  float nL = L + uSh*0.3*sw*(1.-L) + uHi*0.3*hw*L + uBlack*0.12*(1.-smoothstep(0.,0.25,L));
  nL = max(nL, 0.);
  col *= (L > 1e-4) ? nL / L : 1.;
  if (L <= 1e-4) col += vec3(max(nL,0.));
  // contrast around mid grey (S-curve-ish)
  col = (col - 0.45) * (1. + uCon) + 0.45;
  // fade (lift blacks)
  col += uFade*0.15*(1.-col);
  // saturation + vibrance
  L = luma(col);
  float mx = max(col.r, max(col.g, col.b)), mn = min(col.r, min(col.g, col.b));
  float sat = mx - mn;
  float amt = 1. + uSat + uVib * (1. - clamp(sat*1.5, 0., 1.));
  col = mix(vec3(L), col, max(amt, 0.));
  o = vec4(clamp(col, 0., 1.), 1.);
}`;

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false });
    if (!gl) throw new Error('WebGL2 недоступний у цьому браузері');
    this.gl = gl;
    const sh = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr));
    this.pr = pr; gl.useProgram(pr);
    const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    this.u = {};
    for (const n of ['t', 'uAsp', 'uCC', 'uCS', 'uZoom', 'uAng', 'uOff', 'uTex', 'uExp', 'uCon', 'uHi', 'uSh', 'uTemp', 'uTint', 'uSat', 'uVib', 'uSharp', 'uBlack', 'uFade', 'uColor', 'uHal', 'uHalR', 'uHalT'])
      this.u[n] = gl.getUniformLocation(pr, n);
  }

  // source: any TexImageSource (canvas, VideoFrame, ImageBitmap). srcW/srcH its pixel size.
  // geo: {cc:[x,y], cs:[w,h], zoom, a, ox, oy}  colour: settings object or null for none.
  render(source, srcW, srcH, geo, color) {
    const gl = this.gl, u = this.u;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.uniform1i(u.t, 0);
    gl.uniform1f(u.uAsp, srcW / srcH);
    gl.uniform2f(u.uCC, geo.cc[0], geo.cc[1]);
    gl.uniform2f(u.uCS, geo.cs[0], geo.cs[1]);
    gl.uniform1f(u.uZoom, geo.zoom || 1);
    gl.uniform1f(u.uAng, geo.a || 0);
    gl.uniform2f(u.uOff, geo.ox || 0, geo.oy || 0);
    gl.uniform2f(u.uTex, 1 / srcW, 1 / srcH);
    const c = color || {};
    gl.uniform1i(u.uColor, color ? 1 : 0);
    gl.uniform1f(u.uExp, (c.exposure || 0) / 100 * 2);
    gl.uniform1f(u.uCon, (c.contrast || 0) / 100 * 0.6);
    gl.uniform1f(u.uHi, (c.highlights || 0) / 100);
    gl.uniform1f(u.uSh, (c.shadows || 0) / 100);
    gl.uniform1f(u.uBlack, (c.blacks || 0) / 100);
    gl.uniform1f(u.uTemp, (c.temperature || 0) / 100);
    gl.uniform1f(u.uTint, (c.tint || 0) / 100);
    gl.uniform1f(u.uSat, (c.saturation || 0) / 100);
    gl.uniform1f(u.uVib, (c.vibrance || 0) / 100 * 0.8);
    gl.uniform1f(u.uSharp, (c.sharpness || 0) / 100);
    gl.uniform1f(u.uFade, (c.fade || 0) / 100);
    gl.uniform1f(u.uHal, (c.halation || 0) / 100);
    gl.uniform1f(u.uHalR, (0.004 + (c.halRadius || 0) / 100 * 0.036)); // fraction of frame height
    gl.uniform1f(u.uHalT, 0.55 + (c.halThreshold || 0) / 100 * 0.4);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
