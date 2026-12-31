import { Client } from "pg";
import { collectResourceBudget } from "../src/runtime/resource-budget-report.js";
if(process.env.NODE8P_RESOURCE_REPORT_CONFIRMED!=="true"||!process.env.DATABASE_URL)throw new Error("Run only against an isolated authorized database with NODE8P_RESOURCE_REPORT_CONFIRMED=true");
const client=new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:2500});
try{
 await client.connect();await client.query("BEGIN");await client.query("SET TRANSACTION READ ONLY");await client.query("SET LOCAL statement_timeout='5s'");
 const report=await collectResourceBudget(client);await client.query("ROLLBACK");
 console.log(JSON.stringify({schemaVersion:"NODE8P_RESOURCE_BUDGET_V1",generatedAt:new Date().toISOString(),...report},null,2));
}finally{await client.end();}
