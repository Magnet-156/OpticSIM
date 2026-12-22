import type {BeamCamera} from './beam-drawing';
import {beamFrameTransform, type BeamFrame} from './beam-frame';
export type BeamPresenter = {
  kind: string;
  upload: (image: CanvasImageSource) => void;
  draw: (frame: BeamFrame, camera: BeamCamera) => void;
  clear: () => void;
  dispose: () => void;
};
/** A single textured rectangle per camera frame; optical contours stay in the worker. */
export function createBeamPresenter(canvas: HTMLCanvasElement, forceCanvas = false): BeamPresenter {
  const gl = forceCanvas
    ? null
    : canvas.getContext('webgl', {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: true,
        preserveDrawingBuffer: false,
      });
  const resize = (c: BeamCamera) => {
    const w = Math.max(1, Math.round(c.width * c.dpr)),
      h = Math.max(1, Math.round(c.height * c.dpr));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    canvas.style.width = c.width + 'px';
    canvas.style.height = c.height + 'px';
  };
  if (gl) {
    const shader = (type: number, source: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, source);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
        throw new Error(gl.getShaderInfoLog(s) || 'Beam display shader failed');
      return s;
    };
    const vs = shader(
      gl.VERTEX_SHADER,
      'attribute vec2 p; uniform vec2 viewport; uniform vec2 size; uniform vec3 view; varying vec2 uv; void main(){uv=p; vec2 pixel=p*size*view.x+view.yz; gl_Position=vec4(pixel.x/viewport.x*2.0-1.0,1.0-pixel.y/viewport.y*2.0,0,1);}',
    );
    const fs = shader(
      gl.FRAGMENT_SHADER,
      (gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)?.precision
        ? 'precision highp float;'
        : 'precision mediump float;') +
        ' varying vec2 uv; uniform sampler2D image; void main(){gl_FragColor=texture2D(image,uv);}',
    );
    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Beam display program failed');
    gl.useProgram(program);
    const buffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);
    const p = gl.getAttribLocation(program, 'p');
    gl.enableVertexAttribArray(p);
    gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    const viewport = gl.getUniformLocation(program, 'viewport'),
      size = gl.getUniformLocation(program, 'size'),
      view = gl.getUniformLocation(program, 'view');
    gl.uniform1i(gl.getUniformLocation(program, 'image'), 0);
    const clear = () => {
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    };
    return {
      kind: 'webgl',
      upload(image) {
        const {width, height} = image as {width: number; height: number};
        const limit = gl.getParameter(gl.MAX_TEXTURE_SIZE);
        if (width > limit || height > limit) throw new Error('Beam image exceeds the graphics texture size.');
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image as TexImageSource);
        if (gl.getError() !== gl.NO_ERROR) throw new Error('Beam texture upload failed.');
      },
      draw(frame, c) {
        resize(c);
        gl.viewport(0, 0, canvas.width, canvas.height);
        clear();
        const [k, , , , x, y] = beamFrameTransform(frame, c);
        gl.uniform2f(viewport, c.width, c.height);
        gl.uniform2f(size, frame.raster.width, frame.raster.height);
        gl.uniform3f(view, k, x, y);
        const [a, b, w, h] = c.clip;
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(
          Math.round(a * c.dpr),
          Math.round((c.height - b - h) * c.dpr),
          Math.round(w * c.dpr),
          Math.round(h * c.dpr),
        );
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      },
      clear,
      dispose() {
        gl.deleteTexture(texture);
        gl.deleteBuffer(buffer);
        gl.deleteProgram(program);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
      },
    };
  }
  const ctx = canvas.getContext('2d'),
    cached = document.createElement('canvas'),
    back = cached.getContext('2d', {willReadFrequently: true});
  if (!ctx || !back) throw new Error('The beam display is unavailable.');
  return {
    kind: 'canvas',
    upload(image) {
      const source = image as {width: number; height: number};
      if (cached.width !== source.width) cached.width = source.width;
      if (cached.height !== source.height) cached.height = source.height;
      back.clearRect(0, 0, cached.width, cached.height);
      back.drawImage(image, 0, 0);
    },
    draw(frame, c) {
      resize(c);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.save();
      ctx.scale(c.dpr, c.dpr);
      ctx.beginPath();
      ctx.rect(c.clip[0], c.clip[1], c.clip[2], c.clip[3]);
      ctx.clip();
      const [k, , , , x, y] = beamFrameTransform(frame, c);
      ctx.drawImage(cached, x, y, frame.raster.width * k, frame.raster.height * k);
      ctx.restore();
    },
    clear() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    },
    dispose() {
      cached.width = 1;
      cached.height = 1;
    },
  };
}
