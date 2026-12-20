/** Published inputs, not Draft inputs. Browser values never change the contract. */
export interface InputShape {
  type:'string'|'integer'|'number'|'boolean'|'array';
  description?:string;required?:boolean;default?:unknown;const?:true;
  enum?:string[];items?:{type:string;enum?:string[]};format?:string;
  minimum?:number;maximum?:number;minLength?:number;maxLength?:number;
  minItems?:number;maxItems?:number;examples?:string[];
}
export interface PublishedInterface {
  inputs?:Record<string,unknown>;
  available?:boolean;reason?:string;top_level_file?:unknown;
  undeclared_input_policy?:string;
}
export interface RunField {key:string;shape:InputShape}
export interface RunForm {fields:RunField[];unavailableReason:string}
export interface FieldValue {text:string;supplied:boolean}
export type FormValues=Record<string,FieldValue>;
export type RunInputs=Record<string,unknown>;
export function describeRunForm(iface?:PublishedInterface|null):RunForm{
  const entries=Object.entries(iface?.inputs&&typeof iface.inputs==='object'?iface.inputs:{});
  const fields:RunField[]=[];
  for(const [key,raw] of entries){
    if(!raw||typeof raw!=='object')continue;
    const shape=raw as InputShape;
    if(!['string','integer','number','boolean','array'].includes(shape.type))continue;
    if(shape.type==='array'&&(shape.items?.type!=='string'||
      (Array.isArray(shape.default)&&shape.default.some(v=>typeof v!=='string'||
        (!arrayChoices(shape)&&(v.includes('\n')||v.includes('\r')))))))continue;
    if(shape.type==='array'&&!arrayChoices(shape)&&
      shape.items?.enum?.some(v=>v===''||v.includes('\n')||v.includes('\r')))continue;
    fields.push({key,shape});
  }
  const unavailableReason=iface?.top_level_file?
    'This workflow requires a file input that this page cannot provide. Use the existing Workflow MCP interface.':
    iface?.available===false?'This Published Workflow is unavailable here ('+(iface.reason||'unsupported interface')+').':
    fields.length!==entries.length?'Use Workflow MCP for this input contract.':'';
  return {fields,unavailableReason};
}
export function arrayChoices(shape:InputShape):string[]|undefined{
  const choices=shape.type==='array'?shape.items?.enum:undefined;
  if(!choices)return undefined;
  // Checkboxes cannot add repeated items. Keep the multiline control for
  // contracts or defaults that already depend on duplicates.
  if((shape.minItems??0)>choices.length||
    (Array.isArray(shape.default)&&new Set(shape.default).size!==shape.default.length))return undefined;
  return choices;
}
export function writeField(shape:InputShape,value:unknown,present:boolean):FieldValue{
  if(!present){
    if((Array.isArray(shape.enum)||shape.type==='boolean'||arrayChoices(shape))&&Object.hasOwn(shape,'default'))value=shape.default;
    else return {text:'',supplied:false};
  }
  const text=arrayChoices(shape)?JSON.stringify(value):shape.type==='array'?(value as string[]).join('\n'):
    Array.isArray(shape.enum)?String(shape.enum.indexOf(value as string)+1):String(value);
  return {text,supplied:present};
}
export function initialValues(form:RunForm,original?:RunInputs):FormValues{
  return Object.fromEntries(form.fields.filter(({shape})=>shape.const!==true).map(({key,shape})=>
    [key,original!==undefined?writeField(shape,original[key],Object.hasOwn(original,key)):
      writeField(shape,shape.default,Object.hasOwn(shape,'default'))]));
}
export function readField(shape:InputShape,field:FieldValue={text:'',supplied:false}):{present:boolean;value?:unknown}{
  if(shape.const===true)return {present:true,value:true};
  const value=field.text;
  if(arrayChoices(shape))return field.supplied?{present:true,value:selectedArrayValues(field)}:{present:false};
  if(Array.isArray(shape.enum))return value===''?{present:false}:{present:true,value:shape.enum[Number(value)-1]};
  if(shape.type==='boolean')return value===''?{present:false}:{present:true,value:value==='true'};
  if(shape.type==='integer'||shape.type==='number')return value===''?{present:false}:{present:true,value:Number(value)};
  if(shape.format==='date')return value===''?{present:false}:{present:true,value};
  const present=value!==''||shape.required===true||field.supplied;
  return {present,value:shape.type==='array'?(value===''?[]:value.split('\n')):value};
}
export function collectRunInputs(form:RunForm,values:FormValues):RunInputs{
  if(form.unavailableReason)throw Error(form.unavailableReason);
  return Object.fromEntries(form.fields.flatMap(({key,shape})=>{
    const field=readField(shape,values[key]);
    return field.present?[[key,field.value]]:[];
  }));
}
export function selectedArrayValues(field?:FieldValue):string[]{
  return field?.text?JSON.parse(field.text) as string[]:[];
}
export function choiceLabel(value:string):string{
  return value===''?'Empty string':value.charAt(0).toUpperCase()+value.slice(1);
}
export function fieldChoices(shape:InputShape):{value:string;label:string}[]{
  const choices=shape.type==='boolean'?[{value:'true',label:'True'},{value:'false',label:'False'}]:
    (shape.enum??[]).map((v,i)=>({value:String(i+1),label:choiceLabel(v)}));
  if(!Object.hasOwn(shape,'default'))choices.unshift({value:'',label:shape.required?'Select…':'Not supplied'});
  return choices;
}
export function fieldPlaceholder(shape:InputShape):string|undefined{
  if(shape.type==='array')return 'One item per line';
  if(shape.type==='integer'||shape.type==='number'){
    if(Number.isFinite(shape.minimum)&&Number.isFinite(shape.maximum))return shape.minimum+'–'+shape.maximum;
    if(Number.isFinite(shape.minimum))return 'Min '+shape.minimum;
    if(Number.isFinite(shape.maximum))return 'Max '+shape.maximum;
  }
  if(shape.type==='string'&&shape.format!=='date')return shape.examples?.[0];
}
