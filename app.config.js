// Keep the original GitHub Pages base intact; the independently authenticated
// account edition is mounted at its own origin, not at /lianji-web/.
module.exports = ({ config }) => {
  if (process.env.TRAIL_ACCOUNT !== '1') return config;
  return { ...config, experiments: { ...config.experiments, baseUrl: '' } };
};
