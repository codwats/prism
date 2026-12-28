// Home page hero only: the mouse is a light shining through the logo (DESIGN.md, Motion).
// Without WebGL2 on a real GPU nothing is drawn and the plain logo stays.

const REST = 0.3;

// How strong the light is, from the mouse's distance to the logo's edge in px.
export function lightStrength(distance) {
  return REST + (1 - REST) * Math.exp(-distance / 150);
}

const VERTEX = `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1, 0, 1); }`;

// Works in CSS pixels, y down. `c` is light added on a dark page, ink taken away on a light one.
const fragment = count => `#version 300 es
precision highp float;
uniform vec2 size, light;
uniform vec4 logo; // x, y, width, height
uniform float power;
uniform bool dark;
uniform vec3 colors[${count}];
uniform sampler2D mask;
out vec4 pixel;

const float REACH = 160.;

float glyph(vec2 p) {
  vec2 uv = (p - logo.xy) / logo.zw;
  return uv == clamp(uv, 0., 1.) ? texture(mask, uv).a : 0.;
}

// Light streaming through the letters, away from the mouse. Red and blue bend apart slightly.
vec3 rays(vec2 p, float noise) {
  vec2 outside = max(logo.xy - p, p - logo.xy - logo.zw);
  if (max(outside.x, outside.y) > REACH) return vec3(0);
  float away = length(light - p), reach = min(away, REACH);
  vec2 dir = (light - p) / max(away, .001), side = vec2(-dir.y, dir.x);
  vec3 sum = vec3(0);
  for (int i = 0; i < 48; i++) {
    float t = (float(i) + noise) / 48. * reach;
    vec2 at = p + dir * t, bend = side * t * .025;
    sum += vec3(glyph(at + bend), glyph(at), glyph(at - bend)) * exp(-t / 45.) * (1. - t / REACH);
  }
  return sum * reach / 48. / 45.;
}

// One beam per color out of the gem, in the order of its bars.
vec3 fan(vec2 p, vec2 gem, vec2 dir) {
  vec2 side = vec2(-dir.y, dir.x);
  vec3 sum = vec3(0);
  for (int i = 0; i < ${count}; i++) {
    float k = float(i) / ${count - 1}. * 2. - 1.;
    vec2 d = normalize(dir + side * k * .34), q = p - gem - side * k * logo.w * .15;
    float along = dot(q, d), across = dot(q, vec2(-d.y, d.x)) / (3. + max(along, 0.) * .07);
    sum += (dark ? colors[i] : 1. - colors[i]) * exp(-across * across) * smoothstep(-2., 14., along) * exp(-max(along, 0.) / 90.);
  }
  return sum;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y);
  float noise = fract(52.98 * fract(dot(p, vec2(.0671, .0058))));
  vec2 gem = logo.xy + logo.zw * vec2(.466, .304), axis = gem - light;
  float away = length(axis);

  // On top of the gem there is no far side, so the color leaves both sides.
  float behind = smoothstep(logo.z * .3, 0., away);
  vec3 color = mix(fan(p, gem, axis / max(away, .001)), fan(p, gem, vec2(1, 0)) + fan(p, gem, vec2(-1, 0)), behind);

  float t = clamp(dot(p - light, axis) / max(dot(axis, axis), .001), 0., 1.);
  float beam = exp(-pow(length(p - light - axis * t) / 2.5, 2.));
  float glow = exp(-length(p - light) / 26.);

  vec3 c = rays(p, noise) * (dark ? .6 : .32) + color * (dark ? .85 : .7) + (beam * .22 + glow * .3) * power * (dark ? 1. : .3);
  vec2 edge = min(p, size - p);
  c = clamp(c * power * smoothstep(0., 40., min(edge.x, edge.y)) + (noise - .5) / 255., 0., 1.);
  float most = max(c.r, max(c.g, c.b));
  // Text sits above and below the logo: hold the light there to what keeps it at 4.5:1 contrast.
  float limit = mix(1., dark ? .2 : .11, smoothstep(-26., 8., max(logo.y - p.y, p.y - logo.y - logo.w)));
  float hold = pow(1. + pow(most / limit, 4.), -.25);
  c *= hold;
  most *= hold;
  pixel = vec4(dark ? c : most - c, most);
}`;

export async function initHeroLight(hero, colors) {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: true }); // null when software-drawn
  if (!gl) return;
  const logos = [...hero.querySelectorAll('img')]; // one per theme, same shape and size
  await logos[0].decode();

  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment(colors.length)]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`Hero light: ${gl.getProgramInfoLog(program)}`);
  gl.useProgram(program);
  const at = name => gl.getUniformLocation(program, name);
  const uniforms = { size: at('size'), light: at('light'), logo: at('logo'), power: at('power'), dark: at('dark') };
  gl.uniform3fv(at('colors'), colors.flatMap(hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)));
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, logos[0]);
  gl.generateMipmap(gl.TEXTURE_2D);

  canvas.className = 'hero-light';
  canvas.setAttribute('aria-hidden', 'true');
  hero.prepend(canvas);

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let mouse = null; // null: the resting light, all that touch and reduced motion visitors get
  let shown = null;
  let frame = 0;
  let last = 0;
  const wake = () => {
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(draw);
  };

  function draw(now) {
    const box = canvas.getBoundingClientRect();
    const rect = logos.find(img => img.offsetWidth).getBoundingClientRect();
    const logo = { x: rect.x - box.x, y: rect.y - box.y, w: rect.width, h: rect.height };
    const goal = mouse
      ? {
        ...mouse,
        power: lightStrength(Math.hypot(
          Math.max(logo.x - mouse.x, 0, mouse.x - logo.x - logo.w),
          Math.max(logo.y - mouse.y, 0, mouse.y - logo.y - logo.h),
        )),
      }
      : { x: logo.x - logo.w * 0.3, y: logo.y - logo.h * 0.7, power: REST };
    shown ??= { ...goal, power: 0 };
    const step = reduced.matches ? 1 : 1 - Math.exp(-Math.max(now - last, 0) / (mouse ? 80 : 170));
    last = now;
    let settled = true;
    for (const key of ['x', 'y', 'power']) {
      const gap = goal[key] - shown[key];
      const done = Math.abs(gap) < (key === 'power' ? 0.002 : 0.3);
      shown[key] = done ? goal[key] : shown[key] + gap * step;
      settled &&= done || step === 1;
    }

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(uniforms.size, canvas.width, canvas.height);
    gl.uniform2f(uniforms.light, shown.x, shown.y);
    gl.uniform4f(uniforms.logo, logo.x, logo.y, logo.w, logo.h);
    gl.uniform1f(uniforms.power, shown.power);
    gl.uniform1i(uniforms.dark, document.documentElement.classList.contains('wa-dark'));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    frame = settled ? 0 : requestAnimationFrame(draw);
  }

  hero.addEventListener('pointermove', e => {
    if (e.pointerType === 'touch' || reduced.matches) return;
    const box = canvas.getBoundingClientRect();
    mouse = { x: e.clientX - box.x, y: e.clientY - box.y };
    wake();
  });
  hero.addEventListener('pointerleave', () => { mouse = null; wake(); });
  new MutationObserver(wake).observe(document.documentElement, { attributeFilter: ['class'] }); // theme switch
  new ResizeObserver(() => {
    // One canvas pixel per CSS pixel: soft light gains nothing from a retina-sized canvas.
    canvas.width = canvas.clientWidth;
    canvas.height = canvas.clientHeight;
    wake();
  }).observe(canvas);
}
