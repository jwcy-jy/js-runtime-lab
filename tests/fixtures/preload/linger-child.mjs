// 什么都不做，但活到握手超时之后 —— 用来把「静默 preload」测成 timeout，
// 而不是 exited_before_handshake：后者说明子进程先退了，超时这条分支根本没被走到。
setTimeout(function () { process.exitCode = 0; }, 4000);
