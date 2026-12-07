// 渲染异常兜底。React 19 下渲染期未捕获的异常会把整棵树卸载——没有任何边界时,任何一处
// 子视图抛错都是整页空白、只能重启应用(本机用量首卡点「开始扫描」白屏即是如此)。
// 包住内容区:出错时只替换这一块,标题栏与设置仍可用;包住根:至少给出重试 / 重新加载。
import { Component } from 'react';
import { AlertCircle, RefreshCw, RotateCcw } from 'lucide-react';

const errorText = (error) => String(error?.message || error || '未知错误').replace(/\s+/g, ' ').slice(0, 300);

export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
    this.retry = () => this.setState({ error: null });
    this.reload = () => window.location.reload();
  }

  static getDerivedStateFromError(error) { return { error }; }

  componentDidCatch(error, info) {
    // 主进程会把渲染层的 console.error 写进 startup-debug.log,现场排障时能直接看到异常文本
    console.error('[Quota Desk] 界面渲染出错:', errorText(error), info?.componentStack || '');
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const card = <div className="render-error-card" role="alert">
      <AlertCircle size={18} />
      <div><b>这块界面出了点问题</b><small>{errorText(error)}</small></div>
      <div className="render-error-actions">
        <button type="button" className="primary-button" onClick={this.retry}><RotateCcw size={13} />重试</button>
        <button type="button" className="outline-button" onClick={this.reload}><RefreshCw size={13} />重新加载界面</button>
      </div>
    </div>;
    // page:根级兜底,此时连标题栏都没了,卡片在整页居中
    return this.props.page ? <div className="render-error-page">{card}</div> : card;
  }
}
