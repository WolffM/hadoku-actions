// Stand-in GitHub API for wait-for-ci's selftest: every workflow's push run on
// any commit is the one in $FAKE_CI_CONCLUSION ('success' or another
// conclusion). Prints its port, then serves until killed.
import { createServer } from 'node:http';

const server = createServer((req, res) => {
	const conclusion = process.env.FAKE_CI_CONCLUSION || 'success';
	res.setHeader('content-type', 'application/json');
	res.end(JSON.stringify({ workflow_runs: [{ run_number: 1, status: 'completed', conclusion, html_url: req.url }] }));
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
