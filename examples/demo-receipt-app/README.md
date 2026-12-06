# 收款登记演示

用于框架验收的虚构小项目。金额以整数分表示；同一张发票的已收金额不能超过应收金额。不同金额不能重用同一个幂等键。两个并发请求经过异步解析后，在单进程同步登记区核对余额、写入收款和更新合计，因此并发重试只会产生一条记录。

黑盒测试从 Fetch `Request` 进入 HTTP 处理器，检查响应状态及重读余额。演示状态存在内存中，范围限于单个 Node 进程。测试不监听端口、不连接数据库或远程环境。

从框架仓库根目录运行：

```bash
node --experimental-strip-types --test examples/demo-receipt-app/tests/*.test.ts examples/demo-receipt-app/tests/e2e/finance/*.spec.ts
```
