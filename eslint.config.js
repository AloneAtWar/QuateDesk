// 只接 React hooks 的两条规则。rules-of-hooks 在 lint 阶段拦住「hook 写在提前 return 之后」
// 这类会让 React 卸载整棵树的写法(本机用量首卡点「开始扫描」白屏的根因);
// 插件 recommended 里的 React Compiler 规则集暂不启用,避免一次性涌入大量历史告警
import reactHooks from 'eslint-plugin-react-hooks';

export default [
  {
    files: ['src/**/*.{js,jsx}'],
    // 默认解析器 Espree 不会自动打开 JSX
    languageOptions: { parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } } },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
];
