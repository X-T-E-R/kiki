import { createServer, request } from 'node:http';

const [upstream, port] = process.argv.slice(2);
const server = createServer((req, res) => {
  const proxy = request(new URL(req.url, upstream), { method: req.method, headers: req.headers }, (reply) => {
    res.writeHead(reply.statusCode, reply.headers);
    reply.pipe(res);
  });
  proxy.on('error', (error) => res.destroy(error));
  req.pipe(proxy);
});
server.listen(Number(port), '127.0.0.1', () => process.send(server.address().port));
process.on('disconnect', () => server.close());
