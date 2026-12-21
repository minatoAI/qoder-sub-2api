import sharp from 'sharp'
import {bad,Failure} from './protocol.ts'

type Block={type:'text',text:string}|{type:'image',source:{type:'base64',media_type:string,data:string}}
export type Content=string|Block[]
export function blocks(content:Content):Block[]{
  return typeof content==='string'?[{type:'text',text:content}]:content
}

export function content(value:unknown):Content {
  if(typeof value==='string')return value
  if(!Array.isArray(value))bad('expected_content')
  const parts:Block[]=value.map(part=>{
    if(['input_text','output_text','text'].includes(part?.type)&&typeof part.text==='string')
      return {type:'text',text:part.text}
    if(part?.type!=='input_image')bad('unsupported_content')
    const url=part.image_url
    if(typeof url!=='string'||!url.startsWith('data:')||part.file_id!=null)bad('inline_image_required')
    const match=/^data:image\/(png|jpeg|jpg|webp);base64,/i.exec(url)
    if(!match)bad('unsupported_image_format')
    const data=url.slice(match[0].length)
    if(data.length>4*Math.ceil(8*1024*1024/3))throw new Failure(400,'image_too_large')
    if(!data||data.length%4||!/^[A-Za-z0-9+/]+={0,2}$/.test(data))bad('invalid_image_base64')
    const mime=match[1].toLowerCase()
    return {type:'image',source:{type:'base64',media_type:'image/'+(mime==='jpg'?'jpeg':mime),data}}
  })
  return parts.some(p=>p.type==='image')?parts:parts.map(p=>p.type==='text'?p.text:'').join('\n')
}

// Decode once at the HTTP boundary before consuming a pending tool result.
export async function validateImages(prompt:Content) {
  if(typeof prompt==='string')return
  for(const part of prompt){
    if(part.type!=='image')continue
    const {data,media_type}=part.source
    const buf=Buffer.from(data,'base64')
    if(buf.length>8*1024*1024)throw new Failure(400,'image_too_large')
    if(buf.toString('base64')!==data)bad('invalid_image_base64')
    if(!(buf.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))||
      buf[0]===255&&buf[1]===216||buf.toString('ascii',0,4)==='RIFF'&&buf.toString('ascii',8,12)==='WEBP'))bad('invalid_image')
    try{
      const image=sharp(buf,{limitInputPixels:32_000_000,failOn:'warning'})
      const meta=await image.metadata()
      if('image/'+meta.format!==media_type)bad('image_mime_mismatch')
      if((meta.pages??1)>1)bad('animated_image_unsupported')
      await image.resize(1,1).raw().toBuffer()
    }catch(e){
      if(e instanceof Failure)throw e
      if(String(e).includes('pixel limit'))throw new Failure(400,'image_too_large')
      bad('invalid_image')
    }
  }
}
