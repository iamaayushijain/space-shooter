import { AetherDigitalVoid, MILKY_WAY_ENV_PLACEHOLDER_URL } from './Scene.js';

const container = document.body;

const voidScene = new AetherDigitalVoid(container, {
  envMapUrl: MILKY_WAY_ENV_PLACEHOLDER_URL,
});

voidScene.init();
voidScene.start();
voidScene.setupHandTracking().catch((err) => {
  console.error('[Aether] Hand tracking failed to start:', err);
});
