#include <flutter/runtime_effect.glsl>
// A Paint shader, not an image filter. There are deliberately no samplers.
uniform vec2 u_scene;
uniform vec2 u_extent;
uniform vec2 u_origin;
uniform vec2 u_basisX;
uniform vec2 u_basisY;
uniform vec2 u_light;
uniform vec4 u_surface;
uniform vec4 u_glow;
uniform vec4 u_tide;
uniform vec4 u_contour;
uniform float u_lens;
out vec4 fragColor;

// Both the scene and its glass panels evaluate the same decorative field in
// scene coordinates. Neither a glyph nor another panel can enter this function.
vec3 sceneAt(vec2 p) {
    float side = max(1.0, min(u_scene.x, u_scene.y));
    vec2 glow = (vec2(0.26, 0.21) + u_light * vec2(0.18, 0.13)) * u_scene;
    float a = 1.0 - smoothstep(0.0, side * 0.95, distance(p, glow));
    float b = 1.0 - smoothstep(0.0, side * 0.78, distance(p, vec2(0.975, 0.90) * u_scene));
    vec3 color = mix(u_surface.rgb, u_glow.rgb, a * u_glow.a);
    color = mix(color, u_tide.rgb, b * u_tide.a);
    float y = p.y / max(u_scene.y, 1.0);
    float curve = (0.70 + 0.44 * (y - 0.61) * (y - 0.61)) * u_scene.x;
    float x = p.x - curve;
    float stepX = u_scene.x * 0.045;
    float dist = min(abs(x), min(abs(x - stepX), abs(x - 2.0 * stepX)));
    return mix(color, u_contour.rgb, (1.0 - smoothstep(0.35, 1.10, dist)) * u_contour.a);
}

void main() {
    // FlutterFragCoord is local to the painted geometry. No texture fetch or
    // GLES texture-y flip: these are logical positions, not render-target UVs.
    vec2 local = FlutterFragCoord().xy;
    vec2 scene = u_origin + u_basisX * local.x + u_basisY * local.y;
    if (u_lens < 0.5) {
        fragColor = vec4(sceneAt(scene), 1.0);
        return;
    }
    vec2 edges = min(local, u_extent - local);
    float rim = 1.0 - smoothstep(0.0, 12.0, min(edges.x, edges.y));
    vec2 normal = edges.x < edges.y
        ? u_basisX * sign(u_extent.x * 0.5 - local.x)
        : u_basisY * sign(u_extent.y * 0.5 - local.y);
    // A varying index at the rim bends the underlying decorative contour.
    vec2 refracted = scene + normal * (5.5 * rim * rim)
        + vec2(sin(local.y * 0.035), cos(local.x * 0.024)) * rim * 1.4;
    vec3 field = sceneAt(refracted);
    fragColor = vec4(mix(field, vec3(1.0), 0.13 * rim * rim), 1.0);
}
