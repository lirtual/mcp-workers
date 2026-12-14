const FREE_INVOCATION_QUERY_LIMIT=50;

export class ScheduledD1BudgetExceeded extends Error {
 constructor(){super('scheduled_d1_query_budget_exceeded');this.name='ScheduledD1BudgetExceeded';}
}

/** Count D1 operations for one scheduled invocation. D1 batch() is charged as
 * one query, matching the Free-plan accounting contract. */
export class ScheduledD1QueryBudget {
 used=0;
 // Keep one batch available for the actual failed Cron admissions, even
 // when the admission loop uses all of its remaining D1 query allowance.
 private cronReceiptReserved=false;
 reserveCronReceipt(){this.cronReceiptReserved=true;}
 releaseCronReceipt(){this.cronReceiptReserved=false;}
 get remaining(){return Math.max(0,FREE_INVOCATION_QUERY_LIMIT-this.used-Number(this.cronReceiptReserved));}
 private charge(){
  if(this.remaining===0)throw new ScheduledD1BudgetExceeded();
  this.used++;
 }
 wrap(db:D1Database):D1Database{
  const budget=this,native=new WeakMap<object,D1PreparedStatement>();
  const wrapStatement=(initial:D1PreparedStatement):D1PreparedStatement=>{
   let statement=initial;
   const wrapped={
    bind(...values:unknown[]){statement=statement.bind(...values);native.set(wrapped as object,statement);return wrapped;},
    first<T>(columnName?:string){budget.charge();return columnName===undefined?statement.first<T>():statement.first<T>(columnName);},
    all<T>(){budget.charge();return statement.all<T>();},
    run(){budget.charge();return statement.run();},
   };
   native.set(wrapped as object,statement);
   return wrapped as unknown as D1PreparedStatement;
  };
  return {
   prepare(query:string){return wrapStatement(db.prepare(query));},
   async batch<T=unknown>(statements:D1PreparedStatement[]){
    budget.charge();return db.batch<T>(statements.map(statement=>native.get(statement as object)??statement));
   },
   async exec(query:string){budget.charge();return db.exec(query);},
  } as unknown as D1Database;
 }
}
