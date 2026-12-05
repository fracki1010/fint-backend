/** @type {import('vitest/config').UserConfig} */
module.exports = {
  test: {
    globals: true,
    include: ["tests/**/*.test.js"],
    fileParallelism: false,
  },
};
