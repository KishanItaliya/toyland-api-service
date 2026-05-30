/**
 * Rynoka — Shiprocket serviceability proxy (keeps API secret off the storefront).
 * GET /serviceability?delivery_postcode=400001&pickup_postcode=395007&weight=0.5&cod=1
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { URL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Load apps/rynoka-shiprocket-proxy/.env (Node does not read .env by itself). */
function loadEnvFile() {
	const envPath = path.join(__dirname, ".env");
	if (!fs.existsSync(envPath)) return false;
	for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq <= 0) continue;
		const key = trimmed.slice(0, eq).trim();
		let val = trimmed.slice(eq + 1).trim();
		if (
			(val.startsWith('"') && val.endsWith('"')) ||
			(val.startsWith("'") && val.endsWith("'"))
		) {
			val = val.slice(1, -1);
		}
		if (process.env[key] === undefined) process.env[key] = val;
	}
	return true;
}

const hasEnvFile = loadEnvFile();

const PORT = Number(process.env.PORT || 3001);
const SR_BASE = "https://apiv2.shiprocket.in";
const PICKUP = process.env.SHIPROCKET_PICKUP_PINCODE || "395007";
const EMAIL = process.env.SHIPROCKET_API_EMAIL || "";
const PASSWORD = process.env.SHIPROCKET_API_PASSWORD || "";
const ALLOW_ORIGIN = process.env.CORS_ORIGIN || "*";

let tokenCache = { token: null, expiresAt: 0 };

function sendJson(res, status, body) {
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Access-Control-Allow-Origin": ALLOW_ORIGIN,
		"Access-Control-Allow-Methods": "GET, OPTIONS",
		"Access-Control-Allow-Headers": "Content-Type, Accept",
	});
	res.end(JSON.stringify(body));
}

async function shiprocketLogin() {
	if (tokenCache.token && Date.now() < tokenCache.expiresAt)
		return tokenCache.token;
	if (!EMAIL || !PASSWORD)
		throw new Error(
			"SHIPROCKET_API_EMAIL and SHIPROCKET_API_PASSWORD required in .env",
		);

	const res = await fetch(`${SR_BASE}/v1/external/auth/login`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
	});
	const data = await res.json();
	if (!res.ok || !data.token) {
		throw new Error(data.message || "Shiprocket login failed");
	}
	tokenCache = {
		token: data.token,
		expiresAt: Date.now() + 9 * 24 * 60 * 60 * 1000,
	};
	return data.token;
}

async function shiprocketServiceability({ pickup, delivery, weight, cod }) {
	const token = await shiprocketLogin();
	const qs = new URLSearchParams({
		pickup_postcode: String(pickup),
		delivery_postcode: String(delivery),
		weight: String(weight),
		cod: String(cod ? 1 : 0),
		declared_value: "499",
	});
	const res = await fetch(
		`${SR_BASE}/v1/external/courier/serviceability/?${qs}`,
		{
			headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
		},
	);
	const data = await res.json();
	if (!res.ok) {
		throw new Error(
			data.message || data.error || "Shiprocket serviceability failed",
		);
	}
	return data;
}

function parseServiceability(srBody) {
	const companies =
		srBody?.data?.available_courier_companies ||
		srBody?.data?.available_courier_company ||
		srBody?.available_courier_companies ||
		[];
	const list = Array.isArray(companies) ? companies : [];
	const serviceable = list.length > 0;

	let minDays = null;
	let maxDays = null;
	let codAvailable = false;

	list.forEach((c) => {
		const etd = c.etd || c.estimated_delivery_days || c.edd || "";
		const match = String(etd).match(/(\d+)/g);
		if (match) {
			const nums = match.map(Number);
			const lo = Math.min(...nums);
			const hi = Math.max(...nums);
			if (minDays === null || lo < minDays) minDays = lo;
			if (maxDays === null || hi > maxDays) maxDays = hi;
		}
		if (c.cod === 1 || c.cod === true || c.is_cod === 1) codAvailable = true;
	});

	if (serviceable && minDays === null) {
		minDays = 2;
		maxDays = 5;
	}

	let eddLabel = "";
	if (minDays != null && maxDays != null) {
		eddLabel = minDays === maxDays ? `${minDays}` : `${minDays}–${maxDays}`;
	}

	return {
		serviceable,
		courierCount: list.length,
		eddDays: eddLabel,
		codAvailable: codAvailable || list.some((c) => c.cod_charges != null),
		couriers: list.slice(0, 3).map((c) => ({
			name: c.courier_name || c.name,
			etd: c.etd || c.estimated_delivery_days,
		})),
	};
}

const server = http.createServer(async (req, res) => {
	if (req.method === "OPTIONS") {
		sendJson(res, 204, {});
		return;
	}

	const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);

	if (url.pathname !== "/serviceability" && url.pathname !== "/health") {
		sendJson(res, 404, { error: "Not found" });
		return;
	}

	if (url.pathname === "/health") {
		sendJson(res, 200, { ok: true });
		return;
	}

	const delivery = (url.searchParams.get("delivery_postcode") || "").replace(
		/\D/g,
		"",
	);
	const pickup = (url.searchParams.get("pickup_postcode") || PICKUP).replace(
		/\D/g,
		"",
	);
	const weight = url.searchParams.get("weight") || "0.5";
	const cod = url.searchParams.get("cod") !== "0";

	if (delivery.length !== 6 || delivery.charAt(0) === "0") {
		sendJson(res, 400, {
			serviceable: false,
			error: "invalid_pincode",
			source: "rynoka-proxy",
		});
		return;
	}

	try {
		const sr = await shiprocketServiceability({
			pickup,
			delivery,
			weight,
			cod,
		});
		const parsed = parseServiceability(sr);
		sendJson(res, 200, {
			source: "shiprocket",
			delivery_postcode: delivery,
			pickup_postcode: pickup,
			...parsed,
		});
	} catch (err) {
		sendJson(res, 502, {
			serviceable: false,
			source: "shiprocket",
			error: err.message || "upstream_error",
		});
	}
});

server.listen(PORT, () => {
	console.log(
		`Rynoka Shiprocket proxy http://127.0.0.1:${PORT}/serviceability`,
	);
	if (!EMAIL || !PASSWORD) {
		console.warn(
			hasEnvFile
				? "WARNING: SHIPROCKET_API_EMAIL / SHIPROCKET_API_PASSWORD missing or empty in .env"
				: "WARNING: No .env file — copy .env.example to .env and add Shiprocket API credentials",
		);
	} else {
		console.log("Shiprocket API credentials loaded from .env");
	}
});
